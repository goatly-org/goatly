import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["src/gatsby-node.ts"],
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  clean: true,
  sourcemap: false,
  outDir: "dist",
  fixedExtension: false,
  deps: { neverBundle: [/^node:/, /^vite$/, /^magic-string$/, /^(little-)?gatsby(\/.*)?$/] },
})
