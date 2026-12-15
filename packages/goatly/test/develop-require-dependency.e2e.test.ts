import type { ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  createSite,
  freePort,
  newPage,
  removeSite,
  startDevelop,
  stopProcess,
} from "./e2e-helpers"

/**
 * `require()` of a dependency in a plugin package's CommonJS file, in develop: the browser gets the
 * dependency's ES module entry (its `module` field), as with webpack. Babel's
 * `_interopRequireDefault(require("outdent")).default` is then the default export, not the module
 * (gatsby-plugin-react-i18next's wrapPageElement threw "_outdent.default is not a function" on
 * every page without translations). Server rendering gets the CommonJS entry from Node.
 */

const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "require-dependency-site", private: true }),
  "gatsby-config.js": `module.exports = { trailingSlash: "always", plugins: ["gatsby-plugin-shout"] }\n`,
  "src/pages/index.jsx": `import * as React from "react"
export default function Index() {
  return <main>page</main>
}
`,
  // a dependency with a CommonJS and an ES module entry, as outdent
  "node_modules/shout/package.json": JSON.stringify({
    name: "shout",
    version: "1.0.0",
    main: "lib/index.js",
    module: "lib-module/index.js",
  }),
  "node_modules/shout/lib/index.js": `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
function shout(s) { return s.toUpperCase() + "!" }
exports.shout = shout;
exports.default = shout;
module.exports = shout;
Object.defineProperty(shout, "__esModule", { value: true });
shout.default = shout;
shout.shout = shout;
`,
  "node_modules/shout/lib-module/index.js": `function shout(s) { return s.toUpperCase() + "!" }
export { shout as default, shout }
`,
  // a plugin compiled by Babel to CommonJS
  "node_modules/gatsby-plugin-shout/package.json": JSON.stringify({
    name: "gatsby-plugin-shout",
    version: "1.0.0",
    main: "index.js",
  }),
  "node_modules/gatsby-plugin-shout/index.js": `module.exports = {}\n`,
  "node_modules/gatsby-plugin-shout/wrap.js": `"use strict";
function _interopRequireDefault(e) { return e && e.__esModule ? e : { default: e }; }
exports.__esModule = true;
exports.wrapPageElement = void 0;
var _react = _interopRequireDefault(require("react"));
var _shout = _interopRequireDefault(require("shout"));
const wrapPageElement = ({ element }) =>
  _react.default.createElement("div", { id: "shout", "data-text": (0, _shout.default)("hello") }, element);
exports.wrapPageElement = wrapPageElement;
`,
  "node_modules/gatsby-plugin-shout/gatsby-browser.js": `exports.wrapPageElement = require("./wrap").wrapPageElement
exports.onInitialClientRender = () => { document.documentElement.dataset.rendered = "true" }
`,
  "node_modules/gatsby-plugin-shout/gatsby-ssr.js": `exports.wrapPageElement = require("./wrap").wrapPageElement\n`,
}

describe("e2e: develop, require() of a dependency in a plugin package", () => {
  let dir: string
  let child: ChildProcess | undefined
  const url = `http://localhost:${PORT}/`

  beforeAll(async () => {
    dir = createSite("require-dependency-site", { files, modules: "goatly" })
    child = await startDevelop(dir, { port: PORT })
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(dir)
  })

  it("server-renders with the dependency's CommonJS entry", async () => {
    const html = await (await fetch(url, { headers: { accept: "text/html" } })).text()
    expect(html).toContain('<div id="shout" data-text="HELLO!">')
  })

  it.skipIf(!chromium)("runs with its ES module entry in the browser", async () => {
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser)
      await page.goto(url)
      await page.waitForFunction(() => document.documentElement.dataset.rendered === "true")
      expect(await page.getAttribute("#shout", "data-text")).toBe("HELLO!")
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  })
})
