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
 *
 * Neither way is atomic: a build that stops while writing leaves the files it was writing, as
 * before. Its HTML state is still marked pending then, so the next build writes them again.
 */
export function writePageFile(file: string, data: string, exists: boolean): void {
  if (exists && overwrite(file, data)) return
  try {
    fs.writeFileSync(file, data)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, data)
  }
}

/** overwrites `file` in place; false when it doesn't exist */
function overwrite(file: string, data: string): boolean {
  let fd: number
  try {
    // (write-only like the "w" of writeFileSync, without its O_TRUNC and O_CREAT)
    fd = fs.openSync(file, fs.constants.O_WRONLY)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
  try {
    const bytes = Buffer.from(data)
    let written = 0
    while (written < bytes.length)
      written += fs.writeSync(fd, bytes, written, bytes.length - written, written)
    if (fs.fstatSync(fd).size > bytes.length) fs.ftruncateSync(fd, bytes.length)
  } finally {
    fs.closeSync(fd)
  }
  return true
}

/** like writePageFile, through libuv's thread pool: other work goes on while the file is written */
export async function writePageFileAsync(file: string, data: string, exists: boolean) {
  if (exists && (await overwriteAsync(file, data))) return
  try {
    await fs.promises.writeFile(file, data)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(file, data)
  }
}

async function overwriteAsync(file: string, data: string): Promise<boolean> {
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(file, fs.constants.O_WRONLY)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
  try {
    const bytes = Buffer.from(data)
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
    write(file: string, data: string, exists: boolean): Promise<void> | undefined {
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
