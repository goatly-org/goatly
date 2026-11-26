import fs from "node:fs"

/**
 * Writes the file `file` through to the disk (fsync), when it exists. Opened for writing: Windows
 * flushes only a handle that may write. (Node's fsync uses F_FULLFSYNC on macOS, which also empties
 * the drive's write cache; Bun's is a plain fsync, which doesn't.) Throws when that fails.
 */
export function syncFile(file: string) {
  let fd: number
  try {
    fd = fs.openSync(file, "r+")
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return
    throw e
  }
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Writes the entries of the directory `dir` through to the disk (files created, renamed or deleted
 * in it). Not on Windows, where a directory can't be opened (nothing to do there).
 */
export function syncDirectory(dir: string) {
  let fd: number
  try {
    fd = fs.openSync(dir, "r")
  } catch {
    return
  }
  try {
    fs.fsyncSync(fd)
  } catch (e) {
    // (EINVAL, EISDIR …: a file system or platform that doesn't sync directories)
    const code = (e as NodeJS.ErrnoException)?.code
    if (code !== "EINVAL" && code !== "EISDIR" && code !== "ENOTSUP" && code !== "EPERM") throw e
  } finally {
    fs.closeSync(fd)
  }
}
