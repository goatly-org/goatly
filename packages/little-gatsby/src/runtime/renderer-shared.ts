import * as exports from "virtual:little-gatsby/renderer"
import type { RendererShared } from "./renderers/types"

/**
 * The exports of the renderer's shared module. A copy of the module namespace: its optional exports
 * (`escapeRawText`) may be missing, which Rolldown would warn about for a direct import.
 */
const shared: RendererShared = { ...exports }

export const headMode = shared.headMode
export const escapeRawText = shared.escapeRawText
