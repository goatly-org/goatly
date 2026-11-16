/**
 * How the `Head` export gets into `<head>` with TanStack Redact.
 *
 * Redact only hoists `<title>`/`<meta>`/`<link>` into `<head>` when it renders the whole document
 * (the root container is `document`). little-gatsby renders into `<div id="___gatsby">`, so the
 * `Head` export works like in Gatsby 5: on the server it is rendered on its own (with the same
 * contexts as the page) into `<head>`, with `data-gatsby-head` markers, and in the browser it is
 * rendered into a detached element and synced into `document.head` (see head-sync.tsx).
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
