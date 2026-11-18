/**
 * How the `Head` export gets into `<head>` with TanStack Redact.
 *
 * The `Head` export works like in Gatsby 5: on the server it is rendered on its own (with the same
 * contexts as the page, inside a `<head>`, so its `<title>`/`<meta>`/`<link>` stay in its markup)
 * into `<head>`, with `data-gatsby-head` markers, and in the browser it is rendered into a detached
 * element through a portal and synced into `document.head` (see head-sync.tsx). `<title>`,
 * `<meta>` and `<link>` rendered by components elsewhere go into `<head>` like with React 19
 * (little-gatsby's patch of Redact, see node/redact-patches/document-metadata.ts) – except inside
 * a portal, so the Head export's elements stay in its container.
 */

/** Gatsby 5's marker of elements owned by the `Head` export. */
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
