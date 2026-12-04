import { defineConfig } from "tsdown"

// the main entry (gatsby-plugin-mdx's compile helpers and the Vite plugin) and the plugin's Node
// APIs, which the gatsby-node.js at the package root re-exports
export default defineConfig({
  entry: { index: "src/index.ts", "gatsby-node": "src/gatsby-node.ts" },
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  clean: true,
  sourcemap: false,
  outDir: "dist",
  fixedExtension: false,
  deps: {
    neverBundle: [/^(goatly|gatsby)(\/.*)?$/, /^node:/, /^vite$/],
  },
})
