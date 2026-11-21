import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { analyzeStaticExports, getStaticExports } from "../src/node/plugins/static-exports"

const analyze = (code: string, file = "gatsby-browser.js") => {
  const { names, unknown } = analyzeStaticExports(file, code)
  return { names: names.sort(), unknown }
}

describe("static exports of plugin API files", () => {
  it.each([
    [
      "ESM",
      `import "./global.css"
       export const onClientEntry = () => {}
       export function onRouteUpdate() {}
       const wrap = ({ element }) => element
       export { wrap as wrapRootElement }`,
      ["onClientEntry", "onRouteUpdate", "wrapRootElement"],
    ],
    [
      "CommonJS",
      `require("./global.css")
       exports.onClientEntry = () => {}
       module.exports.onRouteUpdate = () => {}
       exports.a = exports.b = undefined
       if (process.env.X) exports.onInitialClientRender = () => {}
       exports.onClientEntry.extra = 1
       exports.onClientEntry()`,
      ["a", "b", "onClientEntry", "onInitialClientRender", "onRouteUpdate"],
    ],
    [
      "CommonJS assignments in destructuring patterns and loop heads",
      `;({ onClientEntry: exports.onClientEntry } = apis)
       ;[module.exports.onRouteUpdate = () => {}] = []
       for (exports.onPreRouteUpdate of hooks) {}`,
      ["onClientEntry", "onPreRouteUpdate", "onRouteUpdate"],
    ],
    [
      "CommonJS object literal",
      `const wrapPageElement = () => {}
       module.exports = { wrapPageElement, "onRouteUpdate": () => {}, onClientEntry() {} }`,
      ["onClientEntry", "onRouteUpdate", "wrapPageElement"],
    ],
    [
      "compiled by Babel / TypeScript",
      `"use strict";
       Object.defineProperty(exports, "__esModule", { value: true });
       exports.onRouteUpdate = void 0;
       var _x = require("./x");
       const onRouteUpdate = () => (0, _x.track)();
       exports.onRouteUpdate = onRouteUpdate;
       Object.defineProperty(exports, "onClientEntry", { enumerable: true, get: function () { return _x.onClientEntry } });`,
      ["__esModule", "onClientEntry", "onRouteUpdate"],
    ],
    [
      "an object literal as default export (its keys are APIs)",
      `export default { onClientEntry: () => {}, wrapRootElement({ element }) { return element } }`,
      ["onClientEntry", "wrapRootElement"],
    ],
    ["a function as default export", `export default function () {}`, []],
    [
      "properties and variables named exports",
      `const o = { exports: 1 }; o.exports = 2; class C { exports() {} }
       export const onClientEntry = () => o.exports`,
      ["onClientEntry"],
    ],
  ])("finds every export: %s", (_, code, names) => {
    expect(analyze(code)).toEqual({ names, unknown: false })
  })

  it.each([
    ["export *", `export * from "./apis"`],
    ["module.exports = require()", `module.exports = require("./dist/gatsby-browser")`],
    ["Object.assign(exports)", `Object.assign(exports, require("./apis"))`],
    ["a spread", `const apis = {}; module.exports = { ...apis, onClientEntry() {} }`],
    ["a computed key", `exports[name] = () => {}`],
    ["a computed key in a pattern", `;({ a: module.exports[name] } = apis)`],
    ["a default export from elsewhere", `export { default } from "./apis"`],
    ["a variable as default export", `const apis = {}; export default apis`],
    ["exports.default", `exports.default = { onClientEntry() {} }`],
    ["an export pattern", `export const { onClientEntry } = apis`],
    [
      "Babel's re-export loop",
      `var _apis = require("./apis");
       Object.keys(_apis).forEach(function (key) {
         if (key === "default" || key in exports && exports[key] === _apis[key]) return;
         Object.defineProperty(exports, key, { enumerable: true, get: function () { return _apis[key] } });
       });`,
    ],
    ["TypeScript's __exportStar", `__exportStar(require("./apis"), exports);`],
    ["esbuild", `var src_exports = {}; module.exports = __toCommonJS(src_exports);`],
    ["UMD", `(function (f) { typeof exports === "object" ? f(exports) : f({}) })(function (e) {})`],
    ["a syntax error", `export const onClientEntry = (`],
  ])("reports unknown exports: %s", (_, code) => {
    expect(analyze(code).unknown).toBe(true)
  })

  it("sees through TypeScript's type assertions", () => {
    const code = `export default { onClientEntry: () => {} } satisfies GatsbyBrowser`
    expect(analyze(code, "gatsby-browser.ts")).toEqual({ names: ["onClientEntry"], unknown: false })
  })

  it("still finds the names next to exports it cannot know", () => {
    const code = `module.exports = () => null\nexports.getServerData = async () => ({})`
    expect(analyze(code)).toEqual({ names: ["getServerData"], unknown: true })
  })

  it("reports a file it cannot read as unknown", () => {
    const missing = path.join(os.tmpdir(), "lg-missing", "gatsby-browser.js")
    expect(analyzeStaticExports(missing)).toEqual({ names: [], unknown: true })
  })

  it("reads TypeScript and JSX files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-static-exports-"))
    try {
      const tsx = path.join(dir, "gatsby-browser.tsx")
      fs.writeFileSync(
        tsx,
        `import type { GatsbyBrowser } from "gatsby"\nexport const wrapRootElement: GatsbyBrowser["wrapRootElement"] = ({ element }) => <div>{element}</div>\n`,
      )
      expect(analyzeStaticExports(tsx)).toEqual({ names: ["wrapRootElement"], unknown: false })
      const jsx = path.join(dir, "gatsby-browser.js")
      fs.writeFileSync(
        jsx,
        `export const wrapPageElement = ({ element }) => <main>{element}</main>\n`,
      )
      expect(getStaticExports(jsx)).toEqual(["wrapPageElement"])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
