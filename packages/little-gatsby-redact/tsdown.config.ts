import { defineConfig } from "tsdown"

export default defineConfig({
  // one file per module: the renderer factory returns the paths of the runtime modules, and
  // vite.js is only loaded for the Vite config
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
      /^virtual:/,
      /^(little-)?gatsby(\/.*)?$/,
      /^node:/,
      /^react(-dom)?(\/.*)?$/,
      /^@tanstack\/redact(\/.*)?$/,
      /^vite$/,
      /^oxc-parser$/,
      /^magic-string$/,
    ],
  },
})
