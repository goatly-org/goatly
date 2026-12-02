import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["src/**/*.ts", "!src/**/*.d.ts"],
  unbundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  // (dist/goatly-engine.wasm is written after this by scripts/build-wasm.mjs)
  clean: ["dist/*.js"],
  sourcemap: false,
  outDir: "dist",
  fixedExtension: false,
  deps: { neverBundle: [/^node:/] },
})
