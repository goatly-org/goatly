/** Options of `preact()`. */
export interface PreactOptions {
  /**
   * `gatsby develop` only: loads `preact/debug` in the browser – Preact's development warnings
   * and the Preact DevTools extension. Default: `false`.
   */
  debug?: boolean
  /**
   * `gatsby develop` only: loads `preact/devtools`, which connects the page to the Preact DevTools
   * browser extension (`debug: true` includes it). Default: `true`.
   */
  devtools?: boolean
}

/** The value of gatsby-config's `renderer` option (a goatly `RendererDescriptor`). */
export interface PreactRendererDescriptor {
  name: "preact"
  module: string
  options: PreactOptions
}

/**
 * Renders the site with Preact (preact/compat) instead of react-dom:
 *
 * ```ts
 * // gatsby-config.ts
 * import { preact } from "@goatly/preact"
 * export default { renderer: preact() }
 * ```
 */
export declare function preact(options?: PreactOptions): PreactRendererDescriptor
export default preact
