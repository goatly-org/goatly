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

export async function md5File(filePath: string): Promise<string> {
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
