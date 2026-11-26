import { defineConfig } from "tsdown"

// the Node side: the Vite plugin and the RPC handlers (index), and the CLI for stores saved on disk
// (cli: src/offline, at the dist root like index so `../dist/client` resolves from both); the panel
// (src/client) is built by Vite into dist/client (vite.config.ts), after this build (`clean`
// empties dist)
export default defineConfig({
  entry: { index: "src/index.ts", cli: "src/offline/cli.ts" },
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  clean: true,
  sourcemap: false,
  outDir: "dist",
  fixedExtension: false,
  deps: {
    neverBundle: [
      /^node:/,
      /^bun:/,
      /^(little-)?gatsby(\/.*)?$/,
      /^vite$/,
      /^@vitejs\//,
      /^devframe/,
      /^@devframes\//,
    ],
  },
})
