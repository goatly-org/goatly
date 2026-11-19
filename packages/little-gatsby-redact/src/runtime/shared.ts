import type { HeadMode } from "little-gatsby/node"

/**
 * How the `Head` export gets into `<head>` with TanStack Redact: like Gatsby 5 (portal head mode).
 * On the server it is rendered on its own (with the same contexts as the page, inside a `<head>`,
 * so its `<title>`/`<meta>`/`<link>` stay in its markup) into `<head>`, with `data-gatsby-head`
 * markers, and in the browser it is rendered into a detached element through a portal and synced
 * into `document.head`. `<title>`, `<meta>` and `<link>` rendered by components elsewhere go into
 * `<head>` like with React 19 (little-gatsby-redact's patch of Redact, see
 * redact-patches/document-metadata.ts) – except inside a portal, so the Head export's elements stay
 * in its container.
 */
export const headMode: HeadMode = "portal"
