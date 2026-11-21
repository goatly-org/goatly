import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// the panel: a static single-page app in dist/client, served by Vite DevTools under the dock's base
// (relative asset URLs: the base is chosen by the host)
export default defineConfig({
  root: fileURLToPath(new URL("./src/client", import.meta.url)),
  base: "./",
  plugins: [react()],
  logLevel: "warn",
  build: {
    outDir: fileURLToPath(new URL("./dist/client", import.meta.url)),
    emptyOutDir: true,
    target: "es2022",
    reportCompressedSize: false,
  },
})
