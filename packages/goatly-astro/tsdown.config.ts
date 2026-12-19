import { defineConfig } from "tsdown"

export default defineConfig({
  // one file per module: the integration gives Astro the paths of the runtime modules (aliases,
  // the middleware), which Astro's Vite bundles into the site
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
  deps: {
    neverBundle: [
      /^virtual:/,
      /^astro:/,
      /^astro(\/.*)?$/,
      /^(goatly|gatsby)(\/.*)?$/,
      /^node:/,
      /^react(-dom)?(\/.*)?$/,
      /^vite$/,
    ],
  },
})
