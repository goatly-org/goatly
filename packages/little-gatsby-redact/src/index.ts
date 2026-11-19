import type { RedactOptions } from "./options"

export type { RedactOptions }

/** The value of gatsby-config's `renderer` option (a little-gatsby `RendererDescriptor`). */
export interface RedactRendererDescriptor {
  name: "redact"
  module: string
  options: RedactOptions
}

/**
 * Renders the site with TanStack Redact instead of react-dom: `renderer: redact()` in
 * gatsby-config. Options are checked when little-gatsby loads the renderer.
 *
 * (gatsby-config imports this module before any renderer is loaded, also in sites that build with
 * React: it must not import Redact, Vite or React.)
 */
export function redact(options: RedactOptions = {}): RedactRendererDescriptor {
  return { name: "redact", module: new URL("./renderer.js", import.meta.url).href, options }
}

export default redact
