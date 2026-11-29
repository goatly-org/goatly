/** Options of `redact()`: how TanStack Redact builds the browser bundle. */
export interface RedactOptions {
  /** `"full"` (default): every stable React feature. `"nano"`: features are opt-in. */
  preset?: "full" | "nano"
  /**
   * React features to add to or remove from the preset (browser bundle only). `hydration`,
   * `context` and `portal` are always on: the goatly runtime uses them.
   */
  features?: {
    activity?: boolean
    fragmentRefs?: boolean
    viewTransitions?: boolean
    suspense?: boolean
    memo?: boolean
    forwardRef?: boolean
    lazy?: boolean
    classComponents?: boolean
  }
}

/** The value of gatsby-config's `renderer` option (a goatly `RendererDescriptor`). */
export interface RedactRendererDescriptor {
  name: "redact"
  module: string
  options: RedactOptions
}

/**
 * Renders the site with TanStack Redact instead of react-dom:
 *
 * ```ts
 * // gatsby-config.ts
 * import { redact } from "@goatly/redact"
 * export default { renderer: redact() }
 * ```
 */
export declare function redact(options?: RedactOptions): RedactRendererDescriptor
export default redact
