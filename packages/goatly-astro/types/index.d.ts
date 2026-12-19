import type { AstroIntegration } from "astro"

export interface GoatlyOptions {
  /**
   * Path under which goatly's own Vite dev server serves its modules and HMR socket in `astro dev`
   * (default: "/__goatly/"). Astro's dev server keeps `/`.
   */
  devBase?: string
  /** verbose output of goatly (like `gatsby build --verbose`) */
  verbose?: boolean
}

/**
 * Runs a goatly (Gatsby-compatible) site inside Astro, to migrate it to Astro page by page: Astro
 * answers the URLs it has routes for, goatly serves and builds every other page of the Gatsby
 * site. In `astro.config`:
 *
 * ```js
 * import { defineConfig } from "astro/config"
 * import react from "@astrojs/react"
 * import goatly from "@goatly/astro"
 *
 * export default defineConfig({
 *   srcDir: "./astro", // Astro's own source directory: `src/` stays the Gatsby site's
 *   integrations: [react(), goatly()],
 * })
 * ```
 */
export default function goatly(options?: GoatlyOptions): AstroIntegration
