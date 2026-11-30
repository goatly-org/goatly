import { defineConfig } from "tsdown"

// one file per module: gatsby-node runs in Node, wrap-page-element goes into the site's browser
// bundle and server renderer (through gatsby-browser.js and gatsby-ssr.js), where Vite resolves
// its virtual module and its react / i18next imports from the site
export default defineConfig({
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
      /^(goatly|gatsby)(\/.*)?$/,
      /^node:/,
      /^react(-dom)?(\/.*)?$/,
      /^(i18next|react-i18next)(\/.*)?$/,
      /^vite$/,
    ],
  },
})
