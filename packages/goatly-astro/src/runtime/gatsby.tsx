/**
 * What `import … from "gatsby"` gives a component that Astro renders (as an island, or to static
 * HTML): goatly's browser runtime without its app. There is no page loader and no router here –
 * the page is Astro's.
 *
 * - `Link`, `useLink`, `navigate`: goatly's (path prefix, `trailingSlash`, active state, the `as`
 *   prop, `LinkProvider`). Following a link loads the document.
 * - `graphql`, `useStaticQuery`, `StaticQuery`: compiled by the integration's Vite plugin, the
 *   queries run in goatly's data layer.
 * - `Script`, `withPrefix`, `withAssetPrefix`, `parsePath`, `useScrollRestoration`: goatly's.
 *
 * Not here: a page's `data`/`pageContext` props and its `Head` export (the Astro page provides
 * what the component needs as props), and what gatsby-browser/gatsby-ssr wrap pages in
 * (`wrapRootElement`, `wrapPageElement`): an island gets its providers from the component itself.
 */
import "./location"

export {
  Link,
  LinkProvider,
  useLink,
  useLinkConfig,
  navigate,
  withPrefix,
  withAssetPrefix,
  parsePath,
} from "goatly/runtime/link"
export {
  graphql,
  useStaticQuery,
  StaticQuery,
  StaticQueryContext,
} from "goatly/runtime/static-query"
export {
  Script,
  ScriptStrategy,
  scriptCache,
  scriptCallbackCache,
  collectedScriptsByPage,
} from "goatly/runtime/script"
export { Slice } from "goatly/runtime/slice"
export { useScrollRestoration } from "goatly/runtime/scroll"
export { HtmlAttributes, BodyAttributes } from "goatly/runtime/head-tags"

/** Gatsby's `prefetchPathname`: nothing to do, Astro prefetches its pages itself (`prefetch`). */
export function prefetchPathname(_path: string): void {}

/** Gatsby's `PageRenderer` renders a page of goatly's app: there is none on an Astro page. */
export function PageRenderer(): never {
  throw new Error(
    "PageRenderer is not available in a component that Astro renders: it renders a page of the Gatsby site.",
  )
}
