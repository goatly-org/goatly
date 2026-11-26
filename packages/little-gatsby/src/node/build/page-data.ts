/**
 * The start of page-data.json as render workers write it, up to the page's query result: the
 * result follows as the JSON text the query produced, so it can be taken out of the file again
 * without parsing (`readCachedResult`).
 */
export function pageDataPrefix(componentChunkName: string, pagePath: string, matchPath?: string) {
  return (
    `{"componentChunkName":${JSON.stringify(componentChunkName)},"path":${JSON.stringify(pagePath)},` +
    (matchPath ? `"matchPath":${JSON.stringify(matchPath)},` : "") +
    `"result":`
  )
}
