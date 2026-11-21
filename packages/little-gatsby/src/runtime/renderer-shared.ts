import * as exports from "virtual:little-gatsby/renderer"
import type { HeadMode, RendererShared } from "./renderers/types"

/** the renderer's head mode, when Node knows it (builds, see node/vite/build-flags.ts) */
declare const __LG_HEAD_MODE__: HeadMode

/**
 * An export of the renderer's shared module, read from a copy of the module namespace: its optional
 * exports (`escapeRawText`) may be missing, which Rolldown would warn about for a direct import.
 * (Called as pure: a bundle that needs neither export leaves the module out.)
 */
function sharedExport<K extends keyof RendererShared>(name: K): RendererShared[K] {
  return ({ ...exports } as RendererShared)[name]
}

/**
 * The renderer's head mode. In builds usually a constant, so the bundles leave out the code of the
 * other mode (react-dom 19 bundles have no `Head` sync of "portal" mode).
 */
export const headMode: HeadMode =
  (typeof __LG_HEAD_MODE__ !== "undefined" && __LG_HEAD_MODE__) ||
  /*#__PURE__*/ sharedExport("headMode")
export const escapeRawText = /*#__PURE__*/ sharedExport("escapeRawText")
