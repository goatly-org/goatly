import type { PreactOptions } from "./options"

export type { PreactOptions }

/** The value of gatsby-config's `renderer` option (a goatly `RendererDescriptor`). */
export interface PreactRendererDescriptor {
  name: "preact"
  module: string
  options: PreactOptions
}

/**
 * Renders the site with Preact (preact/compat) instead of react-dom: `renderer: preact()` in
 * gatsby-config. Options are checked when goatly loads the renderer.
 *
 * (gatsby-config imports this module before any renderer is loaded, also in sites that build with
 * React: it must not import Preact, Vite or React.)
 */
export function preact(options: PreactOptions = {}): PreactRendererDescriptor {
  return { name: "preact", module: new URL("./renderer.js", import.meta.url).href, options }
}

export default preact
