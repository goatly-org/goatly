import fs from "node:fs"
import path from "node:path"
import { createContentDigest } from "gatsby/utils"
import { createFileNode, type CreateNodeId } from "./create-file-node"
import { checkFunctions, OWNER, sourceFilesystemCache } from "./create-remote-file-node"
import type { RemoteFileCache } from "./fetch-remote-file"
import { createFilePath } from "./remote-file-names"

export interface CreateFileNodeFromBufferArgs {
  buffer: Buffer | Uint8Array
  /** the buffer's identity, default: the MD5 of its content */
  hash?: string
  cache?: RemoteFileCache
  getCache?: (name: string) => RemoteFileCache
  createNode: (node: Record<string, any>, plugin?: { name: string }) => unknown
  createNodeId: CreateNodeId
  parentNodeId?: string | null
  /** the extension (`.png`), default: the one the content tells, else `.bin` */
  ext?: string
  /** the file name without extension, default: the hash */
  name?: string
}

const cacheId = (hash: string) => `create-file-node-from-buffer-${hash}`

async function processBufferNode({
  buffer,
  hash,
  cache,
  createNode,
  parentNodeId,
  createNodeId,
  ext,
  name,
}: CreateFileNodeFromBufferArgs & { hash: string; name: string; cache: RemoteFileCache }) {
  // the file of this buffer from an earlier build
  let filename = (await cache.get(cacheId(hash))) as string | undefined
  if (!filename) {
    if (typeof ext === `undefined`) {
      const { fileTypeFromBuffer } = await import(`file-type/node`)
      const type = await fileTypeFromBuffer(buffer)
      ext = type ? `.${type.ext}` : `.bin`
    }
    filename = createFilePath(path.join(cache.directory, hash), name, ext)
    await fs.promises.mkdir(path.dirname(filename), { recursive: true })
    await fs.promises.writeFile(filename, buffer)
    await cache.set(cacheId(hash), filename)
  }
  const fileNode = await createFileNode(filename, createNodeId, {})
  fileNode.internal.description = `File "Buffer<${hash}>"`
  fileNode.hash = hash
  fileNode.parent = parentNodeId
  // (File nodes are gatsby-source-filesystem's, whichever plugin creates them)
  await createNode(fileNode, OWNER)
  return fileNode
}

/** hash → the node of its buffer: a buffer is written once per process */
const processingCache = new Map<string, Promise<Record<string, any>>>()

/**
 * Writes a buffer into gatsby-source-filesystem's cache and creates its File node (with its
 * `hash`), as gatsby-source-filesystem's createFileNodeFromBuffer does.
 */
export function createFileNodeFromBuffer({
  buffer,
  hash,
  cache,
  createNode,
  getCache,
  parentNodeId = null,
  createNodeId,
  ext,
  name,
}: CreateFileNodeFromBufferArgs): Promise<Record<string, any>> {
  checkFunctions({ createNodeId, createNode })
  const pluginCache = sourceFilesystemCache({ cache, getCache })
  // (a string, as gatsby-source-filesystem rejects with)
  if (!buffer) return Promise.reject(`bad buffer: ${buffer}`)
  if (!hash) hash = createContentDigest(buffer)
  if (!name) name = hash
  const processing = processingCache.get(hash)
  if (processing) return processing
  const node = processBufferNode({
    buffer,
    hash,
    cache: pluginCache,
    createNode,
    parentNodeId,
    createNodeId,
    ext,
    name,
  })
  processingCache.set(hash, node)
  return node
}
