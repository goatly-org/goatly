import fs from "node:fs"
import path from "node:path"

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
