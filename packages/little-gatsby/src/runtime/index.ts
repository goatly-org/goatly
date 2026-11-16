// Public browser/SSR API – what `import { ... } from "gatsby"` resolves to.
export { Link, navigate, withPrefix, withAssetPrefix, parsePath } from "./link"
export type { GatsbyLinkProps } from "./link"
export { graphql, useStaticQuery, StaticQuery, StaticQueryContext } from "./static-query"
export { Slice } from "./slice"
export {
  Script,
  ScriptStrategy,
  scriptCache,
  scriptCallbackCache,
  collectedScriptsByPage,
  PartytownContext,
  proxyPartytownUrl,
} from "./script"
export { useScrollRestoration } from "./scroll"
export { PageRenderer } from "./page-renderer"
export { HtmlAttributes, BodyAttributes } from "./head-tags"

export function prefetchPathname(path: string): void {
  if (typeof window !== "undefined") window.___loader?.prefetch(path)
}
