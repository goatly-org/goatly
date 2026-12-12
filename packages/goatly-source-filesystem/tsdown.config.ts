import { defineConfig } from "tsdown"

export default defineConfig({
  // one file per module: gatsby-node.js and the package's exports load them by path
  entry: ["src/**/*.ts", "!src/**/*.d.ts"],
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
      /^chokidar$/,
      /^file-type(\/.*)?$/,
      /^mime(\/.*)?$/,
      /^picomatch$/,
    ],
  },
})
