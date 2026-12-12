import fs from "node:fs"
import { slash } from "gatsby/utils"
import {
  buildFileNode,
  limitOpenFiles,
  md5File,
  statsKey,
  type Cache,
  type CreateNodeId,
  type FileNodeOptions,
} from "./file-node"

/**
 * gatsby-source-filesystem's `createFileNode`: the node of a file or directory. Without `fastHash`
 * the digest is the MD5 of the file, kept in `cache` (if given) by modification time and inode.
 */
export async function createFileNode(
  pathToFile: string,
  createNodeId: CreateNodeId,
  pluginOptions: FileNodeOptions = {},
  cache: Cache | null = null,
): Promise<Record<string, any>> {
  const stats = await fs.promises.stat(slash(pathToFile))
  let contentDigest: string | undefined
  if (!stats.isDirectory()) {
    const key = statsKey(stats)
    if (pluginOptions.fastHash) contentDigest = key
    else {
      contentDigest = (cache && (await cache.get(key))) || undefined
      if (!contentDigest) {
        contentDigest = await limitOpenFiles(() => md5File(slash(pathToFile), stats.size))
        if (cache) await cache.set(key, contentDigest)
      }
    }
  }
  return buildFileNode(pathToFile, stats, contentDigest, createNodeId, pluginOptions)
}

export default { createFileNode }
