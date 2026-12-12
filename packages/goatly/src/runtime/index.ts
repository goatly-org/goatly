// Public browser/SSR API – what `import { ... } from "gatsby"` resolves to.
export {
  Link,
  LinkProvider,
  useLink,
  useLinkConfig,
  navigate,
  withPrefix,
  withAssetPrefix,
  parsePath,
} from "./link"
export type {
  GatsbyLinkProps,
  LinkConfig,
  LinkElementProps,
  LinkPrefetch,
  LinkState,
  UseLinkOptions,
  UseLinkResult,
} from "./link"
export type { ViewTransitionDirection, ViewTransitionOption } from "./view-transitions"
export { graphql, useStaticQuery, StaticQuery, StaticQueryContext } from "./static-query"
export { Slice } from "./slice"
export {
  Script,
  ScriptStrategy,
  scriptCache,
  scriptCallbackCache,
  collectedScriptsByPage,
} from "./script"
export { useScrollRestoration } from "./scroll"
export { PageRenderer } from "./page-renderer"
export { HtmlAttributes, BodyAttributes } from "./head-tags"

export function prefetchPathname(path: string): void {
  if (typeof window !== "undefined") window.___loader?.prefetch(path)
}
