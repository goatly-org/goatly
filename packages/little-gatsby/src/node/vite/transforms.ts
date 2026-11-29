import path from "node:path"
import { MagicString } from "magic-string"
import { extractFromSource } from "../query/extract"
import { getStaticExports } from "../plugins/static-exports"
import { parseSync, walk } from "../utils/parser"

/**
 * Transforms `graphql` documents (tags and `graphql()` calls): static queries become imports of
 * their result module, page queries and fragments are replaced by their hash. `exportsPageQuery`:
 * the module exports a page query (which only runs if the module is a page component).
 */
export function transformGraphQLTags(code: string, id: string, opts: { virtualPrefix: string }) {
  const file = id.split("?")[0]!
  const extraction = extractFromSource(file, code)
  if (extraction.error || extraction.tags.length === 0) return null
  const s = new MagicString(code)
  const imports = new Set<string>()
  let exportsPageQuery = false
  for (const tag of extraction.tags) {
    if (tag.kind === "page" && tag.exportName) exportsPageQuery = true
    // a document inside another one (`graphql(q, [graphql(fragment)])`) goes with the outer one
    if (extraction.tags.some((o) => o !== tag && o.start <= tag.start && tag.end <= o.end)) continue
    if (tag.kind === "static") {
      const local = `__lg_sq_${tag.hash}`
      imports.add(`import ${local} from ${JSON.stringify(`${opts.virtualPrefix}${tag.hash}`)};`)
      s.overwrite(tag.start, tag.end, local)
    } else {
      s.overwrite(tag.start, tag.end, JSON.stringify(tag.hash))
    }
  }
  s.prepend(`${[...imports].join("\n")}\n`)
  return {
    code: s.toString(),
    map: s.generateMap({ hires: "boundary", source: file }),
    exportsPageQuery,
  }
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
    program = parseSync(file, code, { lang: langFor(file) }).program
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
export function transformCommonJsApiFile(code: string, file?: string): string | null {
  const named = file
    ? getStaticExports(file, code).filter(
        (name) => /^[A-Za-z_$][\w$]*$/.test(name) && name !== "default" && name !== "__esModule",
      )
    : []
  const calls = findStaticRequires(code, file ?? "module.cjs", "commonjs")
  if (!calls) return null // a syntax error: left to Vite's transform, which reports it
  const imports: string[] = []
  const s = new MagicString(code)
  calls.forEach((call, i) => {
    const local = `__lg_req_${i}`
    imports.push(`import * as ${local}__ns from ${JSON.stringify(call.spec)};`)
    imports.push(`const ${local} = __lg_interop(${local}__ns);`)
    s.overwrite(call.start, call.end, local)
  })
  // a function body, as Node.js runs CommonJS: top-level `return` works and `this` is `exports`
  return `${imports.join("\n")}
${REQUIRE_INTEROP}
const module = { exports: {} };
(function (exports, module) {
${s.toString()}
}).call(module.exports, module.exports, module);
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
 * Scopes that bind `require` themselves are left alone.
 */
export function transformRequireInEsm(code: string, id: string) {
  if (!/\brequire\s*\(/.test(code)) return null
  const file = id.split("?")[0]!
  const calls = findStaticRequires(code, file, "module")
  if (!calls?.length) return null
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

/** `import * as ns` of a converted CommonJS module: its `module.exports`' properties and `default` */
const CJS_NAMESPACE = `function __lg_cjs_ns(m) { return m !== null && (typeof m === "object" || typeof m === "function") ? (m.__esModule ? m : Object.assign(Object.create(null), m, { default: m })) : { default: m } }`
/** a default import of a converted CommonJS module: `exports.default` of a transpiled ES module (`__esModule`), else `module.exports` */
const CJS_DEFAULT = `function __lg_cjs_default(m) { return m && m.__esModule ? m.default : m }`

/**
 * Rewrites imports of CommonJS modules in an ES module served unbundled in development (the
 * packages of plugins, which Vite does not pre-bundle, and their dependencies). The dev server
 * converts those CommonJS modules to ESM with a default export and only the export names it finds
 * statically, so `import * as PropTypes from "prop-types"` (whose `module.exports` is a function
 * call) would get only `default`, and `import { a } from` a name set dynamically would not link.
 * Like webpack and Rolldown, a namespace import becomes `module.exports` plus `default`, and named
 * imports of names the module doesn't export statically read `module.exports`' properties.
 * `cjsExports(spec)`: the static export names of the CommonJS module `spec` resolves to, `null` when
 * it doesn't resolve to one.
 */
export async function transformCjsImportsInEsm(
  code: string,
  id: string,
  cjsExports: (spec: string) => Promise<string[] | null>,
): Promise<{ code: string; map: any } | null> {
  if (!/\bimport\s*(?:[\w$]+\s*(?:,|from\b)|[*{])/.test(code)) return null
  const file = id.split("?")[0]!
  let parsed: any
  try {
    parsed = parseSync(file, code, { lang: langFor(file), sourceType: "module" })
  } catch {
    return null
  }
  if (parsed.errors?.length) return null
  const s = new MagicString(code)
  let changed = false
  for (const [i, stmt] of (parsed.program.body as any[]).entries()) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue
    const specifiers = (stmt.specifiers as any[]).filter((sp) => sp.importKind !== "type")
    const namespace = specifiers.find((sp) => sp.type === "ImportNamespaceSpecifier")
    const named = specifiers.filter((sp) => sp.type === "ImportSpecifier")
    const def = specifiers.find((sp) => sp.type === "ImportDefaultSpecifier")
    if (!namespace && !named.length && !def) continue
    const statics = await cjsExports(stmt.source.value)
    if (!statics) continue
    const importedName = (sp: any) => sp.imported.name ?? sp.imported.value
    const dynamic = named.filter((sp) => !statics.includes(importedName(sp)))
    if (!namespace && !dynamic.length && !def) continue
    const local = `__lg_cjs_${i}`
    const kept = named.filter((sp) => !dynamic.includes(sp))
    const keptList = kept.map((sp) =>
      importedName(sp) === sp.local.name
        ? sp.local.name
        : `${JSON.stringify(importedName(sp))} as ${sp.local.name}`,
    )
    let out = `import ${local}${keptList.length ? `, { ${keptList.join(", ")} }` : ""} from ${JSON.stringify(stmt.source.value)};`
    // like webpack and Rolldown: the default import of a transpiled ES module is `exports.default`
    if (def) out += ` const ${def.local.name} = __lg_cjs_default(${local});`
    if (namespace) out += ` const ${namespace.local.name} = __lg_cjs_ns(${local});`
    if (dynamic.length) {
      const fields = dynamic.map((sp) => `${JSON.stringify(importedName(sp))}: ${sp.local.name}`)
      out += ` const { ${fields.join(", ")} } = ${local};`
    }
    // on the import's own lines, so the source map lines stay the same
    s.overwrite(stmt.start, stmt.end, out)
    changed = true
  }
  if (!changed) return null
  s.append(`\n${CJS_NAMESPACE}\n${CJS_DEFAULT}\n`)
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}

const isRequireId = (n: any) => n?.type === "Identifier" && n.name === "require"

/**
 * The `require("x")` calls with a static string (or a template literal without expressions) that
 * refer to the global `require`, not to one a surrounding scope binds (a parameter, or a declaration
 * in the function or file outside nested functions; block scoping is not distinguished). `null` if
 * the code does not parse, or (for `"module"`) has no import/export statements.
 */
function findStaticRequires(
  code: string,
  file: string,
  sourceType: "module" | "commonjs",
): { start: number; end: number; spec: string }[] | null {
  let parsed: any
  try {
    // "commonjs" accepts top-level `return`
    parsed = parseSync(file, code, { lang: langFor(file), sourceType })
  } catch {
    return null
  }
  if (parsed.errors?.length) return null
  if (sourceType === "module" && !parsed.module?.hasModuleSyntax) return null
  const program = parsed.program

  // 1. the scopes (the program and functions) that bind `require`
  const binding = new Set<any>()
  const scopes: any[] = [program]
  const bind = (n: any) => isRequireId(n) && binding.add(scopes[scopes.length - 1])
  const enterFn = (fn: any) => {
    scopes.push(fn)
    if (fn.params.some(isRequireId)) binding.add(fn)
  }
  const exitFn = () => scopes.pop()
  walk(program, {
    FunctionDeclaration(fn) {
      bind(fn.id) // in the enclosing scope
      enterFn(fn)
    },
    "FunctionDeclaration:exit": exitFn,
    FunctionExpression: enterFn,
    "FunctionExpression:exit": exitFn,
    ArrowFunctionExpression: enterFn,
    "ArrowFunctionExpression:exit": exitFn,
    VariableDeclarator: (n) => bind(n.id),
    ClassDeclaration: (n) => bind(n.id),
    CatchClause: (n) => bind(n.param),
    ImportSpecifier: (n) => bind(n.local),
    ImportDefaultSpecifier: (n) => bind(n.local),
    ImportNamespaceSpecifier: (n) => bind(n.local),
  })
  if (binding.has(program)) return []

  // 2. calls outside those scopes
  const calls: { start: number; end: number; spec: string }[] = []
  let shadowed = 0
  const enter = (fn: any) => binding.has(fn) && shadowed++
  const exit = (fn: any) => binding.has(fn) && shadowed--
  walk(program, {
    FunctionDeclaration: enter,
    "FunctionDeclaration:exit": exit,
    FunctionExpression: enter,
    "FunctionExpression:exit": exit,
    ArrowFunctionExpression: enter,
    "ArrowFunctionExpression:exit": exit,
    CallExpression(node) {
      if (shadowed || !isRequireId(node.callee) || node.arguments.length !== 1) return
      const arg: any = node.arguments[0]
      const spec =
        arg.type === "Literal" && typeof arg.value === "string"
          ? arg.value
          : arg.type === "TemplateLiteral" && arg.expressions.length === 0
            ? arg.quasis[0].value.cooked
            : null
      if (spec != null) calls.push({ start: node.start, end: node.end, spec })
    },
  })
  return calls
}
