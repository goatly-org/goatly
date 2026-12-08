import { defineConfig } from "tsdown"

export default defineConfig({
  // one file per module: the browser entry loads lazy-hydrate.js on demand, and the Node side
  // (gatsby-node, gatsby-worker, the Vite plugin) is loaded by goatly file by file
  entry: ["src/**/*.{ts,tsx}", "!src/**/*.d.ts"],
  unbundle: true,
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
      /^(goatly|gatsby)(\/.*)?$/,
      /^node:/,
      /^react(-dom)?(\/.*)?$/,
      /^vite$/,
      /^magic-string$/,
    ],
  },
})
