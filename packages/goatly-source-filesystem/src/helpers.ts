import { createFileNode } from "./create-file-node"
import type { CreateNodeId } from "./file-node"
import type { RemoteFileCache } from "./fetch-remote-file"

/** what createRemoteFileNode and createFileNodeFromBuffer share */

/** what they pass to `createNode` as the plugin: File nodes are gatsby-source-filesystem's */
const OWNER = { name: `gatsby-source-filesystem` }

export interface HelperArgs {
  cache?: RemoteFileCache
  getCache?: (name: string) => RemoteFileCache
  createNode: (node: Record<string, any>, plugin?: { name: string }) => unknown
  createNodeId: CreateNodeId
  parentNodeId?: string | null
}

/**
 * Checks the functions that callers pass (gatsbyjs/gatsby#6643: the wrong createNodeId) and gives
 * the cache to write to: `cache` or, given `getCache`, gatsby-source-filesystem's (not the caller's).
 */
export function helperCache({ cache, getCache, createNode, createNodeId }: HelperArgs) {
  if (typeof createNodeId !== `function`)
    throw new Error(`createNodeId must be a function, was ${typeof createNodeId}`)
  if (typeof createNode !== `function`)
    throw new Error(`createNode must be a function, was ${typeof createNode}`)
  if (typeof getCache === `function`) cache = getCache(OWNER.name)
  if (typeof cache !== `object`) {
    throw new Error(
      `Neither "cache" or "getCache" was passed. getCache must be function that return Gatsby cache, "cache" must be the Gatsby cache, was ${typeof cache}`,
    )
  }
  return cache
}

/** creates the File node of a file that a helper wrote, with what tells where it came from */
export async function createHelperNode(
  filename: string,
  { createNode, createNodeId, parentNodeId = null }: HelperArgs,
  description: string,
  origin: { url: string } | { hash: string },
) {
  const fileNode = await createFileNode(filename, createNodeId, {})
  fileNode.internal.description = description
  Object.assign(fileNode, origin)
  fileNode.parent = parentNodeId
  await createNode(fileNode, OWNER)
  return fileNode
}
