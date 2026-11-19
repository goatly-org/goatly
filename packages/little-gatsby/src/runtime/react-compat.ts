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
