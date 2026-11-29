import { defineConfig } from "astro/config"
import react from "@astrojs/react"
import goatly from "@goatly/astro"

export default defineConfig({
  // Astro's own source directory: src/ stays the Gatsby site's
  srcDir: "./astro",
  integrations: [react(), goatly()],
})
