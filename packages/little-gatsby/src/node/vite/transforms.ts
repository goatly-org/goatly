import path from "node:path"
import MagicString from "magic-string"
import { parseSync } from "oxc-parser"
import { extractFromSource } from "../query/extract"
import { getStaticExports } from "../plugins/static-exports"

/** Transforms `graphql` tags: static queries become imports of their result module, page queries are removed. */
export function transformGraphQLTags(code: string, id: string, opts: { virtualPrefix: string }) {
  const file = id.split("?")[0]!
  const extraction = extractFromSource(file, code)
  if (extraction.error || extraction.tags.length === 0) return null
  const s = new MagicString(code)
  const imports = new Set<string>()
  for (const tag of extraction.tags) {
    if (tag.kind === "static") {
      const local = `__lg_sq_${tag.hash}`
      imports.add(`import ${local} from ${JSON.stringify(`${opts.virtualPrefix}${tag.hash}`)};`)
      s.overwrite(tag.start, tag.end, local)
    } else {
      s.overwrite(tag.start, tag.end, JSON.stringify(tag.hash))
    }
  }
  s.prepend(`${[...imports].join("\n")}\n`)
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}

function langFor(file: string) {
  const ext = path.extname(file)
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts"
  if (ext === ".tsx") return "tsx"
  return "jsx"
}

/**
 * Rewrites `<html ...>` / `<body ...>` JSX (used inside `Head` exports) to components that set
 * document attributes. React 19 would otherwise treat them as document singletons, React 18 would
 * render real `<html>`/`<body>` elements inside the Head container. Children of react-helmet's (or
 * react-helmet-async's) `<Helmet>` stay: it reads them as props instead of rendering them.
 */
export function transformHtmlBodyJsx(code: string, id: string, headTagsModule: string) {
  if (!/<(html|body)[\s/>]/.test(code)) return null
  const file = id.split("?")[0]!
  let program: any
  try {
    program = parseSync(file, code, { lang: langFor(file) } as any).program
  } catch {
    return null
  }
  const s = new MagicString(code)
  let changed = false
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      node.forEach(visit)
      return
    }
    if (node.type === "JSXElement" && node.openingElement?.name?.name === "Helmet") return
    if (
      (node.type === "JSXOpeningElement" || node.type === "JSXClosingElement") &&
      node.name?.type === "JSXIdentifier"
    ) {
      const name = node.name.name
      if (name === "html" || name === "body") {
        s.overwrite(
          node.name.start,
          node.name.end,
          name === "html" ? "__LgHtmlAttributes" : "__LgBodyAttributes",
        )
        changed = true
      }
    }
    for (const key in node) {
      if (key === "start" || key === "end" || key === "type") continue
      const v = node[key]
      if (v && typeof v === "object") visit(v)
    }
  }
  visit(program)
  if (!changed) return null
  s.prepend(
    `import { HtmlAttributes as __LgHtmlAttributes, BodyAttributes as __LgBodyAttributes } from ${JSON.stringify(headTagsModule)};\n`,
  )
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}

/** What `require(x)` returns, given `import * as ns from x` (CommonJS, ESM and asset modules). */
const REQUIRE_INTEROP = `function __lg_interop(ns) { if (ns && ns.default !== undefined && Object.keys(ns).filter((k) => k !== "default" && k !== "__esModule").length === 0) return ns.default; return ns && ns.__esModule ? ns : (ns && ns.default && typeof ns.default === "object" ? Object.assign({}, ns.default, ns) : ns) }`

/**
 * Converts a CommonJS gatsby-browser / gatsby-ssr file (`exports.onRouteUpdate = ...`,
 * `require("./global.css")`) into ESM so Vite can serve it unbundled in development. Export names
 * found statically (`exports.a = `, `module.exports = { a, b }`) also become named exports, so
 * ESM modules can `import { a } from` it, as with bundlers.
 */
export function transformCommonJsApiFile(code: string, file?: string) {
  const named = file
    ? getStaticExports(file, code).filter(
        (name) => /^[A-Za-z_$][\w$]*$/.test(name) && name !== "default" && name !== "__esModule",
      )
    : []
  const imports: string[] = []
  let i = 0
  const body = code.replace(/\brequire\(\s*(['"`])([^'"`]+)\1\s*\)/g, (_m, _q, spec: string) => {
    const local = `__lg_req_${i++}`
    imports.push(`import * as ${local}__ns from ${JSON.stringify(spec)};`)
    imports.push(`const ${local} = __lg_interop(${local}__ns);`)
    return local
  })
  return `${imports.join("\n")}
${REQUIRE_INTEROP}
const module = { exports: {} };
const exports = module.exports;
${body}
export default module.exports;
${named.map((name, i) => `const __lg_export_${i} = module.exports[${JSON.stringify(name)}];`).join("\n")}
${named.length ? `export { ${named.map((name, i) => `__lg_export_${i} as ${name}`).join(", ")} };` : ""}
`
}

/**
 * Rewrites `require("x")` calls in an ES module (e.g. `import React from "react"` next to
 * `require("./global.css")` or `const logo = require("./logo.png")`, which webpack accepted) to
 * imports, so the module also runs unbundled in development, where `require` is not defined (in
 * the browser and in Vite's SSR module runner). Only calls with a static string are rewritten; the
 * imports are hoisted, so the required modules are evaluated before the module, not at the call.
 * Files that bind `require` themselves are left alone.
 */
export function transformRequireInEsm(code: string, id: string) {
  if (!/\brequire\s*\(/.test(code)) return null
  const file = id.split("?")[0]!
  let program: any
  try {
    const parsed: any = parseSync(file, code, { lang: langFor(file) } as any)
    if (parsed.errors?.length || !parsed.module?.hasModuleSyntax) return null // CommonJS (or broken)
    program = parsed.program
  } catch {
    return null
  }
  const calls: { start: number; end: number; spec: string }[] = []
  let shadowed = false
  const isRequire = (n: any) => n?.type === "Identifier" && n.name === "require"
  const visit = (node: any) => {
    if (shadowed || !node || typeof node !== "object") return
    if (Array.isArray(node)) {
      node.forEach(visit)
      return
    }
    if (
      ((node.type === "VariableDeclarator" ||
        node.type === "FunctionDeclaration" ||
        node.type === "ClassDeclaration") &&
        isRequire(node.id)) ||
      (node.type?.startsWith("Import") &&
        node.type.endsWith("Specifier") &&
        isRequire(node.local)) ||
      ((node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression") &&
        node.params?.some(isRequire))
    ) {
      shadowed = true
      return
    }
    if (node.type === "CallExpression" && isRequire(node.callee) && node.arguments.length === 1) {
      const arg = node.arguments[0]
      const spec =
        arg.type === "Literal" && typeof arg.value === "string"
          ? arg.value
          : arg.type === "TemplateLiteral" && arg.expressions.length === 0
            ? arg.quasis[0].value.cooked
            : null
      if (spec != null) {
        calls.push({ start: node.start, end: node.end, spec })
        return
      }
    }
    for (const key in node) {
      if (key === "start" || key === "end" || key === "type") continue
      const v = node[key]
      if (v && typeof v === "object") visit(v)
    }
  }
  visit(program)
  if (shadowed || calls.length === 0) return null
  const s = new MagicString(code)
  const locals = new Map<string, string>()
  const imports: string[] = []
  for (const call of calls) {
    let local = locals.get(call.spec)
    if (!local) {
      local = `__lg_esm_req_${locals.size}`
      locals.set(call.spec, local)
      imports.push(`import * as ${local}__ns from ${JSON.stringify(call.spec)};`)
      imports.push(`const ${local} = __lg_interop(${local}__ns);`)
    }
    s.overwrite(call.start, call.end, local)
  }
  s.prepend(`${imports.join("\n")}\n${REQUIRE_INTEROP}\n`)
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}
