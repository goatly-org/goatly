import { createFileNode, type CreateNodeId } from "./create-file-node"
import { createFetcher, type FetchRemoteFileArgs, type RemoteFileCache } from "./fetch-remote-file"
import { isWebUri } from "./remote-file-names"

/** what createRemoteFileNode and createFileNodeFromBuffer pass to `createNode` as the plugin */
export const OWNER = { name: `gatsby-source-filesystem` }

/** `cache` or, given `getCache`, gatsby-source-filesystem's cache (not the caller's) */
export function sourceFilesystemCache({
  cache,
  getCache,
}: {
  cache?: unknown
  getCache?: unknown
}): RemoteFileCache {
  if (typeof getCache === `function`) cache = getCache(OWNER.name)
  if (typeof cache !== `object`) {
    throw new Error(
      `Neither "cache" or "getCache" was passed. getCache must be function that return Gatsby cache, "cache" must be the Gatsby cache, was ${typeof cache}`,
    )
  }
  return cache as RemoteFileCache
}

/** checks the functions that callers pass (gatsbyjs/gatsby#6643: the wrong createNodeId) */
export function checkFunctions({
  createNodeId,
  createNode,
}: {
  createNodeId?: unknown
  createNode?: unknown
}) {
  if (typeof createNodeId !== `function`)
    throw new Error(`createNodeId must be a function, was ${typeof createNodeId}`)
  if (typeof createNode !== `function`)
    throw new Error(`createNode must be a function, was ${typeof createNode}`)
}

export interface CreateRemoteFileNodeArgs {
  url: string
  cache?: RemoteFileCache
  getCache?: (name: string) => RemoteFileCache
  createNode: (node: Record<string, any>, plugin?: { name: string }) => unknown
  createNodeId: CreateNodeId
  parentNodeId?: string | null
  auth?: FetchRemoteFileArgs["auth"]
  httpHeaders?: Record<string, string>
  ext?: string | null
  name?: string | null
}

const fetcher = createFetcher()
/** URL → the node of its file: a URL is downloaded once per process */
const processingCache = new Map<string, Promise<Record<string, any>>>()

async function processRemoteNode({
  url,
  cache,
  createNode,
  parentNodeId,
  auth,
  httpHeaders,
  createNodeId,
  ext,
  name,
}: CreateRemoteFileNodeArgs & { cache: RemoteFileCache }) {
  const filename = await fetcher.fetchRemoteFile({ url, cache, auth, httpHeaders, ext, name })
  const fileNode = await createFileNode(filename, createNodeId, {})
  fileNode.internal.description = `File "${url}"`
  fileNode.url = url
  fileNode.parent = parentNodeId
  // (File nodes are gatsby-source-filesystem's, whichever plugin downloads the file)
  await createNode(fileNode, OWNER)
  return fileNode
}

/**
 * Downloads a file into gatsby-source-filesystem's cache and creates its File node (with the
 * `url` it came from), as gatsby-source-filesystem's createRemoteFileNode does. The next builds
 * download it again only if the server tells that it changed (with its ETag).
 */
export function createRemoteFileNode({
  url,
  cache,
  createNode,
  getCache,
  parentNodeId = null,
  auth = {},
  httpHeaders = {},
  createNodeId,
  ext = null,
  name = null,
}: CreateRemoteFileNodeArgs): Promise<Record<string, any>> {
  checkFunctions({ createNodeId, createNode })
  const pluginCache = sourceFilesystemCache({ cache, getCache })
  const processing = processingCache.get(url)
  if (processing) return processing
  if (!url || !isWebUri(url)) {
    throw new Error(
      `url passed to createRemoteFileNode is either missing or not a proper web uri: ${url}`,
    )
  }
  const node = processRemoteNode({
    url,
    cache: pluginCache,
    createNode,
    parentNodeId,
    createNodeId,
    auth,
    httpHeaders,
    ext,
    name,
  })
  processingCache.set(url, node)
  return node
}
