import fs from "node:fs"
import path from "node:path"
import { performance } from "node:perf_hooks"

/**
 * Writes an output file of a page (its HTML or page-data.json) synchronously, in the thread that
 * rendered the page. A build writes two files per page, 200,000 or more for a large site, and the
 * cost per file adds up:
 *
 * - Synchronous calls, not `fs.promises`: `writeFile` takes three trips through libuv's thread
 *   pool (open, write, close) and `mkdir` one more, and all worker threads of the process share that
 *   pool (4 threads by default). Writing 100,000 pages from 3 threads took 22–32 s instead of
 *   30–39 s, with less kernel time.
 * - `exists` (an earlier build wrote the page): the file is overwritten in place – written from the
 *   start and truncated only when the new content is shorter – instead of being truncated to zero
 *   first. Truncating frees the file's blocks and the write allocates new ones, and on ext4
 *   (`auto_da_alloc`) closing a file that was truncated to zero starts its writeback at once.
 *   Rewriting the files of 100,000 pages took 18 s instead of 36 s. A file that is missing after
 *   all is created.
 * - New pages: written first – the build creates the directories of new pages before rendering
 *   them (output-dirs.ts) – and their directory is created when the write finds none.
 * - The content comes in parts (`PageFileData`) – the document around the page's markup, the query
 *   result between the start and the end of page-data.json – and is encoded part by part into a
 *   buffer the thread keeps for it. Joined into one string first, the parts are copied once more
 *   (a string of parts is only flattened when it is written), twice the bytes for content with any
 *   character beyond Latin-1; that garbage – the size of every page, again – was 5% of what the
 *   threads of a build allocated.
 *
 * Neither way is atomic: a build that stops while writing leaves the files it was writing, as
 * before. Its HTML state is still marked pending then, so the next build writes them again.
 */
export function writePageFile(file: string, data: PageFileData, exists: boolean): void {
  const length = encode(data)
  const bytes = encoded!
  if (exists && overwrite(file, bytes, length)) return
  let fd: number
  try {
    fd = fs.openSync(file, "w")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fd = fs.openSync(file, "w")
  }
  try {
    writeAll(fd, bytes, length)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * What a page's file holds: its text, or the text in parts that follow each other. A part is
 * encoded on its own: a surrogate pair is not split between two parts.
 */
export type PageFileData = string | readonly string[]

/** the buffer a thread encodes its files into: grows to the largest file, up to ENCODED_KEPT */
let scratch = Buffer.allocUnsafeSlow(64 * 1024)
/** a file larger than this (bytes) gets a buffer of its own, released with it */
const ENCODED_KEPT = 8 * 1024 * 1024
/** where encode() put the bytes: valid until its next call in this thread */
let encoded: Buffer | undefined

/** encodes `data` as UTF-8 into `encoded`, from its start: the number of bytes */
function encode(data: PageFileData): number {
  let units = 0
  if (typeof data === "string") units = data.length
  else for (const part of data) units += part.length
  // (a UTF-16 code unit takes at most 3 bytes: mostly far more than needed, measured only for
  // content that would not fit)
  let size = 3 * units
  if (size > scratch.length) {
    size = 0
    if (typeof data === "string") size = Buffer.byteLength(data)
    else for (const part of data) size += Buffer.byteLength(part)
    if (size > scratch.length && size <= ENCODED_KEPT)
      scratch = Buffer.allocUnsafeSlow(Math.min(ENCODED_KEPT, 2 ** Math.ceil(Math.log2(size))))
  }
  const target = size > scratch.length ? Buffer.allocUnsafeSlow(size) : scratch
  let length = 0
  if (typeof data === "string") length = target.write(data, 0)
  else for (const part of data) if (part.length) length += target.write(part, length)
  encoded = target
  return length
}

/** a buffer of its own with `data` as UTF-8 (for writes that go on after the call) */
function toBytes(data: PageFileData): Buffer {
  if (typeof data === "string") return Buffer.from(data)
  let size = 0
  for (const part of data) size += Buffer.byteLength(part)
  const bytes = Buffer.allocUnsafe(size)
  let length = 0
  for (const part of data) if (part.length) length += bytes.write(part, length)
  return bytes
}

function writeAll(fd: number, bytes: Buffer, length: number) {
  let written = 0
  while (written < length) written += fs.writeSync(fd, bytes, written, length - written, written)
}

/** overwrites `file` in place; false when it doesn't exist */
function overwrite(file: string, bytes: Buffer, length: number): boolean {
  let fd: number
  try {
    // (write-only like the "w" of writeFileSync, without its O_TRUNC and O_CREAT)
    fd = fs.openSync(file, fs.constants.O_WRONLY)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
  try {
    writeAll(fd, bytes, length)
    if (fs.fstatSync(fd).size > length) fs.ftruncateSync(fd, length)
  } finally {
    fs.closeSync(fd)
  }
  return true
}

/** like writePageFile, through libuv's thread pool: other work goes on while the file is written */
export async function writePageFileAsync(file: string, data: PageFileData, exists: boolean) {
  // (bytes of its own: the thread encodes other files while this one is written)
  const bytes = toBytes(data)
  if (exists && (await overwriteAsync(file, bytes))) return
  try {
    await fs.promises.writeFile(file, bytes)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(file, bytes)
  }
}

async function overwriteAsync(file: string, bytes: Buffer): Promise<boolean> {
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(file, fs.constants.O_WRONLY)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
  try {
    let written = 0
    while (written < bytes.length)
      written += (await handle.write(bytes, written, bytes.length - written, written)).bytesWritten
    if ((await handle.stat()).size > bytes.length) await handle.truncate(bytes.length)
  } finally {
    await handle.close()
  }
  return true
}

/**
 * A filesystem is slow to write a page's file to when a synchronous write takes this long (ms) on
 * average – it takes 0.02–0.1 ms into the page cache of a local disk. What takes milliseconds is
 * creating a file on a bind mount of Docker Desktop, on a network drive, or under an antivirus
 * scanner, and a thread that waits for it does nothing else: 5 workers that write two files per
 * page at 27 ms each build 90 pages a second, however fast they render.
 */
const SLOW_WRITE_MS = 1
/** …measured over this many writes (fewer when the first ones already took that long in sum) */
const WRITES_MEASURED = 8
/**
 * While writes overlap, the disk is tried again after this many files, with synchronous writes:
 * when 8 of them are fast (a quarter of what counts as slow, on average), the writes are
 * synchronous again. A try ends with the first write that is too slow for that, and the next one
 * comes after twice as many files (at most PROBE_EVERY_MAX): on a disk that stays slow, trying
 * costs a write now and then.
 */
const PROBE_EVERY = 512
const PROBE_EVERY_MAX = 65_536

/** how the writer of a thread writes: GOATLY_PAGE_WRITES=sync|overlap (internal, for tests) */
type WriteMode = "sync" | "overlap" | undefined

/**
 * The threads of libuv's pool (UV_THREADPOOL_SIZE: the CLI sets it, see ioThreads): how many file
 * operations of the whole process run at a time
 */
export function ioPoolSize(env: NodeJS.ProcessEnv = process.env): number {
  const size = Number(env.UV_THREADPOOL_SIZE)
  return size >= 1 ? Math.floor(size) : 4
}

/**
 * The size of libuv's thread pool for a build (UV_THREADPOOL_SIZE, read when the pool is first
 * used: set it before): 16 threads per CPU, 32 to 128. They are what lets file writes overlap on a
 * slow filesystem (see createPageWriter) – a thread that waits for the disk needs no CPU – and idle
 * threads cost nothing. undefined: it is set already.
 */
export function ioThreads(cpus: number, env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (env.UV_THREADPOOL_SIZE) return undefined
  return Math.min(128, Math.max(32, 16 * cpus))
}

/**
 * Writes the output files of the pages a thread renders, the way that is fastest on the disk it
 * finds:
 *
 * - synchronously (writePageFile) while that is fast – on a local disk a write is a copy into the
 *   page cache, and a trip through the thread pool per open, write and close costs more than it
 *   saves (see docs/decisions-writing-pages.md);
 * - several at a time (writePageFileAsync) once the writes are slow: `write` then returns a
 *   promise, and the thread goes on rendering while the files are written. Whoever calls it limits
 *   the writes in flight (`window`: pages, by the size of the thread pool) and waits for them
 *   before it reports its pages as written.
 *
 * It measures the synchronous writes, and tries them again now and then while writes overlap.
 */
export function createPageWriter(
  options: {
    mode?: WriteMode
    now?: () => number
    writeSync?: typeof writePageFile
    writeAsync?: typeof writePageFileAsync
    poolSize?: number
    /** told when the writes begin to overlap: what a synchronous write took (ms, on average) */
    onSlow?: (ms: number) => void
  } = {},
) {
  const mode = options.mode ?? (process.env.GOATLY_PAGE_WRITES as WriteMode)
  const now = options.now ?? (() => performance.now())
  const writeSync = options.writeSync ?? writePageFile
  const writeAsync = options.writeAsync ?? writePageFileAsync
  let overlapping = mode === "overlap"
  /** the synchronous writes being measured: how many, and what they took (ms) */
  let count = 0
  let sum = 0
  /** while writes overlap: files written since the disk was last tried, and when it is tried again */
  let sinceProbe = 0
  let probeEvery = PROBE_EVERY
  let probing = false
  const measure = (ms: number) => {
    count++
    sum += ms
    if (mode) return
    // (what 8 writes may take in sum to be fast: known as soon as it is exceeded)
    const limit = (overlapping ? SLOW_WRITE_MS / 4 : SLOW_WRITE_MS) * WRITES_MEASURED
    if (sum >= limit) {
      if (!overlapping) {
        overlapping = true
        options.onSlow?.(sum / count)
        probeEvery = PROBE_EVERY
      } else probeEvery = Math.min(PROBE_EVERY_MAX, probeEvery * 2)
    } else if (count < WRITES_MEASURED) return
    else if (overlapping) {
      overlapping = false
      probeEvery = PROBE_EVERY
    }
    count = sum = sinceProbe = 0
    probing = false
  }
  return {
    /** writes overlap (the disk is slow) */
    get overlapping() {
      return overlapping
    },
    /** pages whose files may be in flight at a time: half the thread pool's size, 2 to 32 */
    window: Math.min(32, Math.max(2, Math.floor((options.poolSize ?? ioPoolSize()) / 2))),
    /** undefined: the file is written; else a promise that settles when it is (or failed) */
    write(file: string, data: PageFileData, exists: boolean): Promise<void> | undefined {
      if (overlapping && !probing) {
        if (mode || ++sinceProbe < probeEvery) return writeAsync(file, data, exists)
        // (the disk is tried again, with this file)
        probing = true
        count = sum = 0
      }
      const start = now()
      writeSync(file, data, exists)
      measure(now() - start)
      return undefined
    },
  }
}

export type PageWriter = ReturnType<typeof createPageWriter>
