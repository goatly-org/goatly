import fs from "node:fs"
import { slash } from "gatsby/utils"
import {
  buildFileNode,
  limitOpenFiles,
  hashFile,
  statsKey,
  type Cache,
  type CreateNodeId,
  type FileNodeOptions,
} from "./file-node"

/**
 * gatsby-source-filesystem's `createFileNode`: the node of a file or directory. A file's digest is
 * kept in `cache` (if given) by modification time, inode and size.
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
    contentDigest = (cache && (await cache.get(key))) || undefined
    if (!contentDigest) {
      contentDigest = await limitOpenFiles(() => hashFile(slash(pathToFile), stats.size))
      if (cache) await cache.set(key, contentDigest)
    }
  }
  return buildFileNode(pathToFile, stats, contentDigest, createNodeId, pluginOptions)
}

export default { createFileNode }
