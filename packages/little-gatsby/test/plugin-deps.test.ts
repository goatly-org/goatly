import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { isPrebundledPluginDep, pluginCommonJsDeps } from "../src/node/vite/plugin-deps"
import { slash } from "../src/node/utils/paths"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-plugin-deps-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function write(files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
}

const cjs = (name: string) => `module.exports = { name: ${JSON.stringify(name)} }\n`
const pkg = (fields: object) => JSON.stringify(fields)

// a plugin like gatsby-plugin-image: an ESM entry for the browser (`module` + `browser` map) that
// imports a chunk, which imports CommonJS and ESM packages; Node code with its own dependencies
write({
  "node_modules/gatsby-plugin-x/package.json": pkg({
    name: "gatsby-plugin-x",
    main: "dist/index.js",
    module: "dist/index.module.js",
    browser: { "./dist/index.module.js": "./dist/index.browser.js" },
  }),
  "node_modules/gatsby-plugin-x/dist/index.browser.js": `import { a } from "./chunk"\nexport { a }\nexport const lazy = () => import("./lazy.js")\n`,
  "node_modules/gatsby-plugin-x/dist/chunk.js": `import * as PropTypes from "prop-types"\nimport camel from "camel-cjs"\nimport { x } from "esm-dep"\nimport React from "react"\nimport { graphql } from "gatsby"\nexport const a = [PropTypes, camel, x, React, graphql]\n`,
  "node_modules/gatsby-plugin-x/dist/lazy.js": `import server from "react-dom/server"\nexport default server\n`,
  "node_modules/gatsby-plugin-x/dist/index.module.js": `import "never-reached"\n`,
  "node_modules/gatsby-plugin-x/gatsby-browser.js": `const helper = require("cjs-helper")\nexports.onRouteUpdate = () => helper\n`,
  "node_modules/gatsby-plugin-x/gatsby-node.js": `const sharp = require("node-only")\nconst fs = require("node:fs")\nrequire("path")\n`,
  // its dependencies
  "node_modules/gatsby-plugin-x/node_modules/prop-types/package.json": pkg({
    name: "prop-types",
    main: "index.js",
  }),
  "node_modules/gatsby-plugin-x/node_modules/prop-types/index.js": cjs("prop-types"),
  "node_modules/camel-cjs/package.json": pkg({ name: "camel-cjs" }),
  "node_modules/camel-cjs/index.js": cjs("camel"),
  "node_modules/cjs-helper/package.json": pkg({
    name: "cjs-helper",
    exports: { ".": { require: "./c.js", default: "./c.js" } },
  }),
  "node_modules/cjs-helper/c.js": cjs("helper"),
  "node_modules/esm-dep/package.json": pkg({
    name: "esm-dep",
    type: "module",
    exports: "./index.js",
  }),
  "node_modules/esm-dep/index.js": `export const x = 1\n`,
  "node_modules/react/package.json": pkg({ name: "react", main: "index.js" }),
  "node_modules/react/index.js": cjs("react"),
  "node_modules/react-dom/package.json": pkg({
    name: "react-dom",
    exports: { "./server": { browser: "./server.browser.js", default: "./server.node.js" } },
  }),
  "node_modules/react-dom/server.browser.js": cjs("server.browser"),
  "node_modules/node-only/package.json": pkg({ name: "node-only" }),
  "node_modules/node-only/index.js": cjs("node-only"),
})

describe("the CommonJS dependencies of plugins' browser code (pre-bundled in develop)", () => {
  const dir = path.join(root, "node_modules/gatsby-plugin-x")
  const deps = pluginCommonJsDeps([{ name: "gatsby-plugin-x", dir }])

  it("follows the browser entry, its relative imports and gatsby-browser, not Node code", () => {
    expect(deps.include.sort()).toEqual(
      [
        "gatsby-plugin-x > camel-cjs",
        "gatsby-plugin-x > cjs-helper",
        "gatsby-plugin-x > prop-types",
        "gatsby-plugin-x > react",
        "gatsby-plugin-x > react-dom/server",
      ].sort(),
    )
  })

  it("tells which imports of the plugin's files are pre-bundled", () => {
    const chunk = `${slash(dir)}/dist/chunk.js`
    expect(isPrebundledPluginDep(deps, chunk, "prop-types")).toBe(true)
    expect(isPrebundledPluginDep(deps, chunk, "esm-dep")).toBe(false)
    expect(isPrebundledPluginDep(deps, chunk, "./lazy.js")).toBe(false)
    // a dependency's own files are not the plugin's
    const nested = `${slash(dir)}/node_modules/prop-types/index.js`
    expect(isPrebundledPluginDep(deps, nested, "prop-types")).toBe(false)
  })
})
