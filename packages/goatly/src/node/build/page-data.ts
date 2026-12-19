import fs from "node:fs"

/**
 * What stands where the page-data of a page would be when the page is a host's own (goatly runs
 * inside another server, see `node/host.ts`): the page loader (`runtime/loader.ts`) then has no
 * page for the URL and navigating to it loads the document, without a failed request.
 */
export const HOST_PAGE_DATA = '{"hostPage":true}'

/**
 * The start of page-data.json as render workers write it, up to the page's query result: the
 * result follows as the JSON text the query produced, so it can be taken out of the file again
 * without parsing (`readPageDataResult`).
 */
export function pageDataPrefix(componentChunkName: string, pagePath: string, matchPath?: string) {
  return (
    `{"componentChunkName":${JSON.stringify(componentChunkName)},"path":${JSON.stringify(pagePath)},` +
    (matchPath ? `"matchPath":${JSON.stringify(matchPath)},` : "") +
    `"result":`
  )
}

/** what render workers write after the result */
const PAGE_DATA_END =
  /^,"staticQueryHashes":(\[(?:"[^"\\]*"(?:,"[^"\\]*")*)?\]),"slicesMap":\{\}\}$/

/**
 * The query result (`{ data, pageContext }` JSON) of a page from its existing page-data.json
 * (`file`), with the file's static query hashes (JSON) when it is exactly what a render worker
 * writes for the page with this result: then it needs to be written again only if they changed.
 * Undefined when the file is missing or has no result.
 */
export function readPageDataResult(
  file: string,
  componentChunkName: string,
  pagePath: string,
  matchPath?: string,
): { resultJson: string; staticQueryHashes?: string } | undefined {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  // written for this page by a render worker: the result is the text between the prefix and the
  // static query hashes (parsing and serializing it again costs several times the read)
  const prefix = pageDataPrefix(componentChunkName, pagePath, matchPath)
  const end = text.lastIndexOf(',"staticQueryHashes":')
  const tail =
    end > prefix.length && text.startsWith(prefix) ? PAGE_DATA_END.exec(text.slice(end)) : null
  if (tail) return { resultJson: text.slice(prefix.length, end), staticQueryHashes: tail[1] }
  // (written by an older version, rewritten by a plugin, or the page's fields changed)
  try {
    const pageData = JSON.parse(text)
    return pageData?.result === undefined
      ? undefined
      : { resultJson: JSON.stringify(pageData.result) }
  } catch {
    return undefined
  }
}
