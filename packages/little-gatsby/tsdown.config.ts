import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["src/**/*.ts", "src/**/*.tsx", "!src/**/*.d.ts"],
  unbundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  clean: true,
  sourcemap: false,
  outDir: "dist",
  fixedExtension: false,
  copy: [
    { from: "src/compat-apis.json", to: "dist" },
    { from: "src/compat/gatsby-package.json", to: "dist/compat" },
  ],
  deps: {
    neverBundle: [
      /^virtual:/,
      /^little-gatsby(\/.*)?$/,
      /^node:/,
      /^react(-dom)?(\/.*)?$/,
      /^@tanstack\/redact(\/.*)?$/,
    ],
  },
})
