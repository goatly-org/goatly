import { createFetcher, type FetchRemoteFileArgs } from "./fetch-remote-file"
import { createHelperNode, helperCache, type HelperArgs } from "./helpers"
import { isWebUri } from "./remote-file-names"

export interface CreateRemoteFileNodeArgs extends HelperArgs {
  url: string
  auth?: FetchRemoteFileArgs["auth"]
  httpHeaders?: Record<string, string>
  ext?: string | null
  name?: string | null
}

const fetchRemoteFile = createFetcher()
/** URL → the node of its file: a URL is downloaded once per process */
const processingCache = new Map<string, Promise<Record<string, any>>>()

/**
 * Downloads a file into gatsby-source-filesystem's cache and creates its File node (with the
 * `url` it came from), as gatsby-source-filesystem's createRemoteFileNode does. The next builds
 * download it again only if the server tells that it changed (with its ETag).
 */
export function createRemoteFileNode(args: CreateRemoteFileNodeArgs): Promise<Record<string, any>> {
  const cache = helperCache(args)
  const { url, auth, httpHeaders, ext, name } = args
  const processing = processingCache.get(url)
  if (processing) return processing
  if (!url || !isWebUri(url)) {
    throw new Error(
      `url passed to createRemoteFileNode is either missing or not a proper web uri: ${url}`,
    )
  }
  const node = (async () => {
    const filename = await fetchRemoteFile({ url, cache, auth, httpHeaders, ext, name })
    return createHelperNode(filename, args, `File "${url}"`, { url })
  })()
  processingCache.set(url, node)
  return node
}
