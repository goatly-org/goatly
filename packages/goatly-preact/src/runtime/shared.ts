import type { HeadMode } from "goatly/node"

/**
 * How the `Head` export gets into `<head>` with Preact: like Gatsby 5 (portal head mode). Preact
 * does not hoist `<title>`, `<meta>` and `<link>` into `<head>` as react-dom 19 does, so on the
 * server the Head export is rendered on its own (with the same contexts as the page) into `<head>`,
 * with `data-gatsby-head` markers, and in the browser it is rendered into a detached element
 * through a portal and synced into `document.head`.
 *
 * (The text of the Head export's scripts and styles is handed to core as source text, see
 * `renderHead` in server.ts: core's default `escapeRawText` applies.)
 */
export const headMode: HeadMode = "portal"
