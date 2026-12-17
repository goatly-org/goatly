import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { extractFromSource } from "../src/node/query/extract"
import { runGraphQL } from "../src/node/query/graphql-runner"
import { buildSchema } from "../src/node/schema"
import { actionsFor, freshState } from "./helpers"
import {
  transformCommonJsApiFile,
  transformGraphQLTags,
  transformHtmlBodyJsx,
  transformRequireInEsm,
} from "../src/node/vite/transforms"

const source = `
import { graphql, useStaticQuery, StaticQuery } from "gatsby"
const sq = graphql\`query Named { site { id } }\`
export default function Page() {
  const a = useStaticQuery(graphql\`{ site { siteMetadata { title } } }\`)
  const b = useStaticQuery(sq)
  return <StaticQuery query={graphql\`{ allFile { totalCount } }\`} render={(d) => d} />
}
export const query = graphql\`query PageQuery($id: String!) { markdownRemark(id: { eq: $id }) { ...Frag } }\`
export const fragment = graphql\`fragment Frag on MarkdownRemark { html }\`
`

describe("query extraction", () => {
  it("classifies static queries, page queries and fragments", () => {
    const { tags, error } = extractFromSource("/site/src/pages/x.tsx", source)
    expect(error).toBeUndefined()
    expect(tags.map((t) => t.kind)).toEqual(["static", "static", "static", "page", "fragment"])
    expect(tags[3]!.exportName).toBe("query")
  })
  it("ignores graphql tags imported from other libraries", () => {
    const code = `import { graphql } from "react-relay"\nconst q = graphql\`query { a }\``
    expect(extractFromSource("/a.ts", code).tags).toEqual([])
  })
  it("reads a tag's raw text, as Gatsby, and a call's string value: GraphQL has its own escapes", async () => {
    freshState()
    for (const slug of ["a.b", "axb"])
      await actionsFor("src").createNode({
        id: slug,
        parent: null,
        children: [],
        slug,
        internal: { type: "Post", contentDigest: slug },
      })
    await buildSchema()
    const query = String.raw`{ allPost(filter: { slug: { regex: "/a\\.b/" } }) { nodes { slug } } }`
    const code = `import { graphql } from "gatsby"
export const tag = graphql\`${query}\`
export const call = graphql(${JSON.stringify(query)})
export const templateCall = graphql(\`${query.replaceAll("\\", "\\\\")}\`)
`
    const { tags } = extractFromSource("/a.js", code)
    expect(tags.map((t) => t.text)).toEqual([query, query, query])
    // (only the literal dot)
    expect(await runGraphQL(tags[0]!.text)).toEqual({
      data: { allPost: { nodes: [{ slug: "a.b" }] } },
    })
  })
  it("rewrites static queries to data module imports and removes page queries", () => {
    const out = transformGraphQLTags(source, "/site/src/pages/x.tsx", {
      virtualPrefix: "virtual:sq/",
    })!
    expect(out.code).toMatch(/import __goatly_sq_\d+ from "virtual:sq\/\d+"/)
    expect(out.code).not.toContain("graphql`")
    expect(out.code).toMatch(/export const query = "\d+"/)
  })
  describe("graphql() calls (gql.tada's form)", () => {
    const calls = `
import { graphql, useStaticQuery, StaticQuery } from "gatsby"
const Frag = graphql(\`fragment Frag on MarkdownRemark { html }\`)
const sq = graphql("query Named { site { id } }")
export default function Page() {
  const a = useStaticQuery(graphql(\`{ site { siteMetadata { title } } }\`))
  const b = useStaticQuery(sq as never)
  return <StaticQuery query={graphql(\`{ allFile { totalCount } }\`)} render={(d) => d} />
}
export const query = graphql(\`query PageQuery($id: String!) { markdownRemark(id: { eq: $id }) { ...Frag } }\`, [Frag])
`
    it("classifies them like tags, with the same hashes", () => {
      const { tags, error } = extractFromSource("/site/src/pages/x.tsx", calls)
      expect(error).toBeUndefined()
      expect(tags.map((t) => [t.kind, t.exportName])).toEqual([
        ["fragment", undefined],
        ["static", undefined],
        ["static", undefined],
        ["static", undefined],
        ["page", "query"],
      ])
      const tagged = extractFromSource("/site/src/pages/x.tsx", source).tags
      expect(tags.find((t) => t.kind === "page")!.hash).toBe(
        tagged.find((t) => t.kind === "page")!.hash,
      )
    })
    it("compiles them away, including the fragments argument", () => {
      const out = transformGraphQLTags(calls, "/site/src/pages/x.tsx", {
        virtualPrefix: "virtual:sq/",
      })!
      expect(out.code).not.toMatch(/graphql\(/)
      expect(out.code).toMatch(/export const query = "\d+"\n/)
      expect(out.code).toMatch(/const Frag = "\d+"/)
      expect(out.code).toMatch(/const sq = __goatly_sq_\d+/)
      expect(out.code).toMatch(/useStaticQuery\(__goatly_sq_\d+\)/)
    })
    it("compiles a document nested in another one's fragments with the outer one", () => {
      const code = `import { graphql } from "gatsby"
export const query = graphql(\`query P { a { ...F } }\`, [graphql(\`fragment F on A { b }\`)])`
      const { tags } = extractFromSource("/site/src/pages/x.tsx", code)
      expect(tags.map((t) => t.kind)).toEqual(["page", "fragment"])
      const out = transformGraphQLTags(code, "/site/src/pages/x.tsx", { virtualPrefix: "v:" })!
      expect(out.code).toMatch(/export const query = "\d+"$/)
    })
    it("recognizes namespace imports, aliases and TypeScript wrappers", () => {
      const code = `import * as Gatsby from "goatly"
import { graphql as gql } from "gatsby"
export const query = (gql(\`{ a }\`) as unknown)!
const s = Gatsby.graphql(\`{ b }\`) satisfies unknown`
      const { tags } = extractFromSource("/a.tsx", code)
      expect(tags.map((t) => [t.text, t.exportName])).toEqual([
        ["{ a }", "query"],
        ["{ b }", undefined],
      ])
    })
    it("leaves graphql() functions of other modules and shadowing bindings alone", () => {
      const other = `import { graphql } from "gql.tada"\nconst q = graphql(\`query { a }\`)`
      expect(extractFromSource("/a.ts", other).tags).toEqual([])
      // Gatsby accepts a global graphql tag, but not a global graphql() function
      expect(extractFromSource("/a.ts", "const q = graphql(`query { a }`)").tags).toEqual([])
      const shadowed = `import { graphql } from "gatsby"
export const createPages = async ({ graphql }) => graphql(\`{ a }\`)
function run(graphql) { return graphql(\`{ b }\`) }
const f = () => { const graphql = (q) => q; return graphql(\`{ c }\`) }
try {} catch (graphql) { graphql(\`{ d }\`) }
export const query = graphql(\`{ e }\`)`
      expect(extractFromSource("/a.ts", shadowed).tags.map((t) => t.text)).toEqual(["{ e }"])
    })
    it("requires a string literal as the first argument, and extracts the other documents", () => {
      const code = `import { graphql, useStaticQuery } from "gatsby"
const a = graphql(\`query { \${field} }\`)
const b = graphql(text)
export const C = () => useStaticQuery(graphql(\`{ site { id } }\`))`
      const result = extractFromSource("/s/src/c.ts", code)
      expect(result.error).toBeUndefined()
      expect(result.callErrors).toHaveLength(2)
      expect(result.callErrors![0]!.message).toMatch(
        /^\/s\/src\/c\.ts:2:11: the first argument of graphql\(\) must be a string literal/,
      )
      expect(result.callErrors![0]).toMatchObject({ line: 2, column: 11 })
      expect(result.tags.map((t) => [t.kind, t.text])).toEqual([["static", "{ site { id } }"]])
    })
    it("finds static queries in variables declared after their use", () => {
      const code = `import { graphql, useStaticQuery, StaticQuery } from "gatsby"
export const Seo = () => useStaticQuery(SeoQuery)
export const Title = () => <StaticQuery query={TitleQuery} render={(d) => d} />
const SeoQuery = graphql(\`query Seo { site { id } }\`)
const TitleQuery = graphql\`query Title { site { id } }\`
function A() { const q = graphql(\`query A { a }\`); return useStaticQuery(q) }
function B() { const q = graphql(\`query B { b }\`); return q }`
      expect(extractFromSource("/s/src/c.tsx", code).tags.map((t) => [t.text, t.kind])).toEqual([
        ["query Seo { site { id } }", "static"],
        ["query Title { site { id } }", "static"],
        ["query A { a }", "static"],
        ["query B { b }", "page"],
      ])
    })
    it("recognizes static queries through optional chains", () => {
      const code = `import * as Gatsby from "gatsby"
export const C = () => Gatsby.useStaticQuery(Gatsby?.graphql(\`{ a }\`))`
      const out = transformGraphQLTags(code, "/s/src/c.ts", { virtualPrefix: "v:" })!
      expect(out.code).toMatch(/useStaticQuery\(__goatly_sq_\d+\)/)
    })
    it("notes imports of the name-keyed types, and aliased useStaticQuery", () => {
      expect(
        extractFromSource(
          "/s/src/a.ts",
          `import type { QueryResult } from "gatsby"\nexport type D = QueryResult<"A">`,
        ).usesRegistry,
      ).toBe(true)
      expect(
        extractFromSource("/s/src/a.ts", `import { type FragmentResult, Link } from "gatsby"`)
          .usesRegistry,
      ).toBe(true)
      expect(
        extractFromSource("/s/src/a.ts", `import type { QueryResult } from "./elsewhere"`)
          .usesRegistry,
      ).toBeUndefined()
      const aliased = `import { graphql, useStaticQuery as useQuery, StaticQuery as SQ } from "gatsby"
export const A = () => useQuery(graphql\`{ a }\`)
export const B = () => <SQ query={graphql\`{ b }\`} render={(d) => d} />`
      expect(extractFromSource("/s/src/a.tsx", aliased).tags.map((t) => t.kind)).toEqual([
        "static",
        "static",
      ])
    })
    it("shadows by lexical scope", () => {
      const code = `import { graphql, useStaticQuery } from "gatsby"
export function C(flag) {
  if (flag) { const graphql = (q) => q; graphql(\`{ local }\`) }
  for (const graphql of []) graphql(\`{ loop }\`)
  class K { static { var graphql = 1; graphql(\`{ staticBlock }\`) } }
  const E = class graphql { m() { return graphql(\`{ classExpression }\`) } }
  return useStaticQuery(graphql(\`{ gatsby }\`))
}
{ function graphql() {} graphql(\`{ block }\`) }`
      expect(extractFromSource("/s/src/c.ts", code).tags.map((t) => t.text)).toEqual(["{ gatsby }"])
    })
  })
  it("keeps <html>/<body> inside react-helmet's <Helmet>, which reads them as props", () => {
    const code = `import { Helmet } from "react-helmet"
export const Seo = ({ lang }) => <Helmet><html lang={lang} /><body className="b" /><title>t</title></Helmet>
export const Head = () => <><html lang="en" /><Seo lang="de" /></>`
    const out = transformHtmlBodyJsx(code, "/a.jsx", "/rt/head-tags.js")!
    expect(out.code).toContain(
      `<Helmet><html lang={lang} /><body className="b" /><title>t</title></Helmet>`,
    )
    expect(out.code).toContain(`<><__GoatlyHtmlAttributes lang="en" /><Seo lang="de" /></>`)
    expect(
      transformHtmlBodyJsx(code.split("\n").slice(0, 2).join("\n"), "/a.jsx", "/rt/h.js"),
    ).toBeNull()
  })
  it("converts CommonJS modules to ESM with named exports for the names found statically", async () => {
    const convert = async (code: string) =>
      (await transformCommonJsApiFile(code, "/x/node_modules/p/helpers.js"))!
    const listed = await convert(
      `function localizedPath() { return "/de/" }\nconst lang = "de"\nmodule.exports = { localizedPath, lang, "not-an-identifier": 1 }`,
    )
    expect(listed).toContain("export default module.exports;")
    expect(listed).toContain(`const __goatly_export_0 = module.exports["localizedPath"];`)
    expect(listed).toContain(`const __goatly_export_1 = module.exports["lang"];`)
    expect(listed).toContain(
      "export { __goatly_export_0 as localizedPath, __goatly_export_1 as lang };",
    )
    const assigned = await convert(
      `"use strict"\nexports.__esModule = true\nexports.onRouteUpdate = exports.a = void 0\nexports.onRouteUpdate = () => "ok"\nexports.default = 1`,
    )
    expect(assigned).toContain(
      "export { __goatly_export_0 as onRouteUpdate, __goatly_export_1 as a };",
    )
    expect(assigned.match(/export default/g)).toHaveLength(1)
    expect(await transformCommonJsApiFile(`module.exports = function () {}`)).not.toContain(
      "export {",
    )
  })
  it("rewrites static require() calls in ES modules to imports", async () => {
    const out = (await transformRequireInEsm(
      [
        `import React from "react"`,
        `require("./global.css")`,
        "const logo = require(`./logo.png`)",
        `const { a } = require('./helpers')`,
        `export const f = () => require("./helpers").b + require(dynamic)`,
        `// require("./in-a-comment")`,
        `const s = 'require("./in-a-string")'`,
        `export const r = require.resolve`,
      ].join("\n"),
      "/site/src/components/x.tsx",
    ))!
    expect(out.code).toContain(`import * as __goatly_esm_req_0__ns from "./global.css";`)
    expect(out.code).toContain(`import * as __goatly_esm_req_1__ns from "./logo.png";`)
    expect(out.code).toContain(
      `const __goatly_esm_req_1 = __goatly_interop(__goatly_esm_req_1__ns);`,
    )
    expect(out.code).toContain("const logo = __goatly_esm_req_1")
    // one import per specifier
    expect(out.code.match(/from "\.\/helpers"/g)).toHaveLength(1)
    expect(out.code).toContain("const { a } = __goatly_esm_req_2")
    expect(out.code).toContain("() => __goatly_esm_req_2.b + require(dynamic)")
    expect(out.code).toContain(`// require("./in-a-comment")`)
    expect(out.code).toContain(`'require("./in-a-string")'`)
    expect(out.code).not.toContain('in-a-comment";')
    expect(out.code).toContain("require.resolve")
  })
  it("gives require() of an ES module what a production build gives: an object with its exports", async () => {
    // (the dev server tells which specifiers resolve to an ES module: an image, a component)
    const esModule = async (spec: string) => /\.(png|mjs)$/.test(spec)
    const esm = (await transformRequireInEsm(
      [
        `export const logo = require("./logo.png")`,
        `export const again = require("./logo.png").default`,
        `export const data = require("./data.json")`,
      ].join("\n"),
      "/site/src/components/x.tsx",
      undefined,
      esModule,
    ))!
    expect(esm.code).toContain(
      `const __goatly_esm_req_0 = __goatly_es_module(__goatly_esm_req_0__ns);`,
    )
    expect(esm.code.match(/from "\.\/logo\.png"/g)).toHaveLength(1)
    expect(esm.code).toContain(
      `const __goatly_esm_req_1 = __goatly_interop(__goatly_esm_req_1__ns);`,
    )
    expect(esm.code.match(/^function __goatly_es_module\(/gm)).toHaveLength(1)
    const cjs = (await transformCommonJsApiFile(
      `exports.Layout = require("./layout.mjs").default\nexports.data = require("./data.json")`,
      "/site/gatsby-ssr.js",
      undefined,
      esModule,
    ))!
    expect(cjs).toContain(`const __goatly_req_0 = __goatly_es_module(__goatly_req_0__ns);`)
    expect(cjs).toContain(`const __goatly_req_1 = __goatly_interop(__goatly_req_1__ns);`)
    // without ES modules among them, the code is what it was
    const plain = (await transformRequireInEsm(
      `export const data = require("./data.json")`,
      "/site/src/x.js",
      undefined,
      esModule,
    ))!
    expect(plain.code).not.toContain("__goatly_es_module")
    expect(plain.code).toBe(
      (await transformRequireInEsm(`export const data = require("./data.json")`, "/site/src/x.js"))!
        .code,
    )
  })
  it("require() of an ES module returns its exports with __esModule, of a CommonJS module the exports", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-require-"))
    try {
      const write = (name: string, code: string) => {
        fs.writeFileSync(path.join(dir, name), code)
        return JSON.stringify(pathToFileURL(path.join(dir, name)).href)
      }
      // (as Vite serves an image: a module whose default export is its URL)
      const image = write("logo.mjs", `export default "/assets/logo.png"`)
      const layout = write("layout.mjs", `export default function Layout() {}`)
      const counter = write(
        "counter.mjs",
        `export let count = 0\nexport const add = () => ++count\nexport default "counter"`,
      )
      const fn = write("fn.cjs", `module.exports = function fn() {}`)
      const out = (await transformRequireInEsm(
        [
          `export const image = require(${image})`,
          `export const layout = require(${layout})`,
          `export const counter = require(${counter})`,
          `export const fn = require(${fn})`,
        ].join("\n"),
        "/site/src/x.js",
        undefined,
        (spec) => spec.endsWith(".mjs"),
      ))!
      const mod = await import(
        /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(out.code)}`
      )
      expect(mod.image).toEqual({ default: "/assets/logo.png" })
      expect(mod.image.__esModule).toBe(true)
      expect(Object.keys(mod.image)).toEqual(["default"])
      expect(typeof mod.layout.default).toBe("function")
      expect(Object.keys(mod.counter).sort()).toEqual(["add", "count", "default"])
      // the exports as they are now (live bindings)
      mod.counter.add()
      expect(mod.counter.count).toBe(1)
      expect(typeof mod.fn).toBe("function")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("require() of a dependency's ES module gives Babel's interop its default export, as webpack", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-require-"))
    try {
      const write = (name: string, code: string) => {
        fs.writeFileSync(path.join(dir, name), code)
        return JSON.stringify(pathToFileURL(path.join(dir, name)).href)
      }
      // outdent's ES module entry, which the browser gets: a default export and a named one
      const outdent = write(
        "outdent.mjs",
        `function outdent() { return "outdented" }\nexport { outdent as default, outdent }`,
      )
      // the ES module entry of @babel/runtime's helper: only a default export, called as it is
      const helper = write(
        "interopRequireDefault.mjs",
        `export default function _interopRequireDefault(e) { return e && e.__esModule ? e : { default: e } }`,
      )
      // a plugin's file compiled by Babel (gatsby-plugin-react-i18next's wrapPageElement)
      const out = (await transformCommonJsApiFile(
        [
          `var _interopRequireDefault = require(${helper})`,
          `var _outdent = _interopRequireDefault(require(${outdent}))`,
          `exports.text = (0, _outdent.default)()`,
          `exports.named = require(${outdent}).outdent()`,
        ].join("\n"),
        "/site/node_modules/gatsby-plugin-x/dist/wrap.js",
        undefined,
        () => "dependency",
      ))!
      const mod = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(out)}`)
      expect([mod.text, mod.named]).toEqual(["outdented", "outdented"])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("leaves CommonJS files and scopes that bind require alone", async () => {
    const esm = (decl: string) =>
      transformRequireInEsm(`${decl}\nexport const a = require("./a")`, "/site/src/x.js")
    expect(
      await transformRequireInEsm(`const a = require("./a")\nmodule.exports = a`, "/x.js"),
    ).toBe(null)
    expect(
      await esm(
        `import { createRequire } from "node:module"\nconst require = createRequire(import.meta.url)`,
      ),
    ).toBe(null)
    expect(await esm(`import require from "./req"`)).toBe(null)
    expect(await esm("")).not.toBe(null)
    // only the function that binds it
    const wrapped = (await esm(`export function wrap(require) { return require("./inner") }`))!.code
    expect(wrapped).toContain(`from "./a"`)
    expect(wrapped).not.toContain(`from "./inner"`)
    expect(wrapped).toContain(`return require("./inner")`)
  })
  it("converts only real require() calls of CommonJS modules", async () => {
    const out = (await transformCommonJsApiFile(
      [
        `// require("./in-a-comment")`,
        `const s = 'require("./in-a-string")'`,
        `const a = require("./a")`,
        `const w = function (require, module, exports) { require("./bundled") }`,
        `exports.a = a`,
      ].join("\n"),
      "/x/node_modules/p/index.js",
    ))!
    expect(out).toContain(`import * as __goatly_req_0__ns from "./a";`)
    expect(out).toContain("const a = __goatly_req_0")
    expect(out.match(/^import /gm)).toHaveLength(1)
    expect(out).toContain(`// require("./in-a-comment")`)
    expect(out).toContain(`'require("./in-a-string")'`)
    expect(out).toContain(`{ require("./bundled") }`)
    // a top-level binding: nothing is a call of the global require
    expect(
      await transformCommonJsApiFile(
        `var require = window.req\nexports.a = require("./a")`,
        "/x.js",
      ),
    ).not.toContain("import ")
    // a syntax error is left to Vite's transform, which reports it
    expect(await transformCommonJsApiFile(`require("./a")\nexports.a = (`, "/x.js")).toBe(null)
  })
  it("converts require() of an identifier that `define` sets to a string (gatsby-plugin-layout)", async () => {
    const code = `var Layout = require(GATSBY_LAYOUT_COMPONENT_PATH)\nmodule.exports = Layout`
    const defines = { GATSBY_LAYOUT_COMPONENT_PATH: JSON.stringify("/site/src/layouts/index.js") }
    const out = (await transformCommonJsApiFile(code, "/x/node_modules/p/wrap-page.js", defines))!
    expect(out).toContain(`import * as __goatly_req_0__ns from "/site/src/layouts/index.js";`)
    expect(out).toContain("var Layout = __goatly_req_0")
    // Windows paths (require.resolve in gatsby-config) get forward slashes
    const win = { GATSBY_LAYOUT_COMPONENT_PATH: JSON.stringify("C:\\site\\src\\layout.js") }
    expect(await transformCommonJsApiFile(code, "/x.js", win)).toContain(
      `from "C:/site/src/layout.js";`,
    )
    // undefined, or defined as something other than a string: left as it is
    const others: (Record<string, string> | undefined)[] = [
      undefined,
      {},
      { GATSBY_LAYOUT_COMPONENT_PATH: "1" },
      { GATSBY_LAYOUT_COMPONENT_PATH: "window.layoutPath" },
    ]
    for (const d of others)
      expect(await transformCommonJsApiFile(code, "/x.js", d)).not.toContain("import ")
    expect(
      (await transformRequireInEsm(`export const L = require(LAYOUT)`, "/site/src/x.js", {
        LAYOUT: JSON.stringify("./layout.js"),
      }))!.code,
    ).toContain(`from "./layout.js"`)
  })
  it("runs converted CommonJS code like Node.js does (top-level return, this === exports)", async () => {
    const out = (await transformCommonJsApiFile(
      [
        `exports.self = this === exports`,
        `exports.a = 1`,
        `if (typeof window === "undefined") return`,
        `exports.b = 2`,
      ].join("\n"),
      "/x/node_modules/p/index.js",
    ))!
    const url = `data:text/javascript,${encodeURIComponent(out)}`
    const mod = await import(/* @vite-ignore */ url)
    expect(mod.default).toEqual({ self: true, a: 1 })
    expect(mod.a).toBe(1)
  })
  it("require() of a CommonJS module that exports a function with __esModule returns the function", async () => {
    // @babel/runtime/helpers/interopRequireDefault, which gatsby-plugin-manifest's gatsby-ssr
    // requires: Node 24+ adds "module.exports" to the namespace of a CommonJS module
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-require-"))
    try {
      const helper = path.join(dir, "interopRequireDefault.cjs")
      fs.writeFileSync(
        helper,
        `function _interopRequireDefault(e) { return e && e.__esModule ? e : { default: e } }\n` +
          `module.exports = _interopRequireDefault, module.exports.__esModule = true, module.exports["default"] = module.exports`,
      )
      const out = (await transformCommonJsApiFile(
        `var _interop = require(${JSON.stringify(pathToFileURL(helper).href)})\nexports.wrapped = _interop(1)`,
        "/x/node_modules/p/common.js",
      ))!
      const mod = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(out)}`)
      expect(mod.default.wrapped).toEqual({ default: 1 })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("rewrites <html>/<body> in Head exports", () => {
    const out = transformHtmlBodyJsx(
      `export const Head = () => <><html lang="en" /><body className="x"></body><title>t</title></>`,
      "/a.tsx",
      "/rt/head-tags.js",
    )!
    expect(out.code).toContain(`<__GoatlyHtmlAttributes lang="en" />`)
    expect(out.code).toContain(`<__GoatlyBodyAttributes className="x"></__GoatlyBodyAttributes>`)
    expect(out.code).toContain(`from "/rt/head-tags.js"`)
  })
})
