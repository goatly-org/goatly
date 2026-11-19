import * as ReactDOM from "react-dom"
import type { HeadMode } from "./types"

/**
 * `true` with react-dom 18, `false` with react-dom 19 (and 19 canary/experimental builds).
 *
 * react-dom 19 hoists `<title>`/`<meta>`/`<link>` rendered anywhere in the tree into `<head>`
 * (server and client). That shipped together with the resource APIs (`preinit`, `preload`), so
 * their presence identifies it. react-dom 18 renders head elements where they are, and its Node
 * stream writer pads chunks with NUL bytes (see `renderBody` in react-server.ts).
 *
 * Server and browser evaluate this against the same react-dom (one copy: Vite `resolve.dedupe`
 * in the browser and dev SSR, an external resolved from the site in the SSR bundle), so the
 * tree rendered on the server and the tree that hydrates always take the same branch.
 */
export const LEGACY_REACT: boolean =
  typeof (ReactDOM as { preinit?: unknown }).preinit !== "function"

export const headMode: HeadMode = LEGACY_REACT ? "portal" : "hoist"
