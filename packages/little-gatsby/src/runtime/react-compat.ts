import * as ReactDOM from "react-dom"

/**
 * `true` with react-dom 18, `false` with react-dom 19 (and 19 canary/experimental builds).
 *
 * react-dom 19 hoists `<title>`/`<meta>`/`<link>` rendered anywhere in the tree into `<head>`
 * (server and client). That shipped together with the resource APIs (`preinit`, `preload`), so
 * their presence identifies it. react-dom 18 renders head elements where they are, and its Node
 * stream writer pads chunks with NUL bytes (see `renderToStringAsync` in ssr.tsx).
 *
 * Server and browser evaluate this against the same react-dom (one copy: Vite `resolve.dedupe`
 * in the browser and dev SSR, an external resolved from the site in the SSR bundle), so the
 * tree rendered on the server and the tree that hydrates always take the same branch.
 */
export const LEGACY_REACT: boolean =
  typeof (ReactDOM as { preinit?: unknown }).preinit !== "function"

/** Gatsby 5's marker of elements owned by the `Head` export (React 18 path only). */
export const HEAD_ATTRIBUTE = "data-gatsby-head"

/** Elements a `Head` export may render (Gatsby 5 `VALID_NODE_NAMES` without html/body). */
export const VALID_HEAD_TAGS: ReadonlySet<string> = new Set([
  "link",
  "meta",
  "style",
  "title",
  "base",
  "noscript",
  "script",
])
