import { createHash } from "node:crypto"
import fs from "node:fs"

/**
 * Drop-in replacement for `gatsby-core-utils`' md5File (used by gatsby-source-filesystem).
 * The original creates one hash-wasm instance per file; with tens of thousands of files hashed
 * concurrently this exhausts the process' memory mappings (Gatsby itself grinds to a halt).
 * Native `node:crypto` produces the same hex digest, faster and without WebAssembly memories.
 * Concurrency is bounded so that huge directories don't run into EMFILE.
 */
const MAX_OPEN = 64
let open = 0
const waiting: Array<() => void> = []

function acquire(): Promise<void> {
  if (open < MAX_OPEN) {
    open++
    return Promise.resolve()
  }
  return new Promise((resolve) => waiting.push(() => (open++, resolve())))
}

function release() {
  open--
  waiting.shift()?.()
}

/**
 * regular files up to one chunk of a read stream are read and hashed at once, without thread pool
 * round trips (larger ones stay streamed: read synchronously, they were slower on a cold page
 * cache, where reading no longer overlapped hashing)
 */
export const WHOLE_FILE_MAX = 64 * 1024

export async function md5File(filePath: string): Promise<string> {
  // (stat before opening: a FIFO would block the synchronous open)
  const stats = fs.statSync(filePath)
  if (stats.isFile() && stats.size <= WHOLE_FILE_MAX)
    return createHash("md5").update(fs.readFileSync(filePath)).digest("hex")
  await acquire()
  try {
    return await new Promise<string>((resolve, reject) => {
      const hash = createHash("md5")
      const input = fs.createReadStream(filePath)
      input.on("error", reject)
      input.on("data", (chunk) => hash.update(chunk))
      input.on("end", () => resolve(hash.digest("hex")))
    })
  } finally {
    release()
  }
}
