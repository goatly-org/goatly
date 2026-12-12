import fs from "node:fs"
import path from "node:path"
import { createContentDigest } from "gatsby/utils"
import { limitOpenFiles } from "./file-node"
import { createHelperNode, helperCache, type HelperArgs } from "./helpers"
import { createFilePath } from "./remote-file-names"

export interface CreateFileNodeFromBufferArgs extends HelperArgs {
  buffer: Buffer | Uint8Array
  /** the buffer's identity, default: the MD5 of its content */
  hash?: string
  /** the extension (`.png`), default: the one the content tells, else `.bin` */
  ext?: string
  /** the file name without extension, default: the hash */
  name?: string
}

const cacheId = (hash: string) => `create-file-node-from-buffer-${hash}`
/** hash → the node of its buffer: a buffer is written once per process */
const processingCache = new Map<string, Promise<Record<string, any>>>()

/**
 * Writes a buffer into gatsby-source-filesystem's cache and creates its File node (with its
 * `hash`), as gatsby-source-filesystem's createFileNodeFromBuffer does.
 */
export function createFileNodeFromBuffer(
  args: CreateFileNodeFromBufferArgs,
): Promise<Record<string, any>> {
  const cache = helperCache(args)
  const { buffer, name } = args
  let { ext } = args
  // (a string, as gatsby-source-filesystem rejects with)
  if (!buffer) return Promise.reject(`bad buffer: ${buffer}`)
  const hash = args.hash || createContentDigest(buffer)
  const processing = processingCache.get(hash)
  if (processing) return processing
  const node = (async () => {
    // the file of this buffer from an earlier build
    let filename = (await cache.get(cacheId(hash))) as string | undefined
    if (!filename) {
      if (typeof ext === `undefined`) {
        const { fileTypeFromBuffer } = await import(`file-type/node`)
        const type = await fileTypeFromBuffer(buffer)
        ext = type ? `.${type.ext}` : `.bin`
      }
      filename = createFilePath(path.join(cache.directory, hash), name || hash, ext)
      await fs.promises.mkdir(path.dirname(filename), { recursive: true })
      await limitOpenFiles(() => fs.promises.writeFile(filename!, buffer))
      await cache.set(cacheId(hash), filename)
    }
    return createHelperNode(filename, args, `File "Buffer<${hash}>"`, { hash })
  })()
  processingCache.set(hash, node)
  return node
}
