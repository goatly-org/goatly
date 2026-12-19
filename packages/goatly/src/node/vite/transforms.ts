import path from "node:path"
import { MagicString } from "magic-string"
import { extractFromSource } from "../query/extract"
import { getStaticExports } from "../plugins/static-exports"
import { parseSync, walk } from "../utils/parser"
import { slash } from "../utils/paths"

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
  /** the static queries the module imports the results of: their hash and text as written */
  const staticQueries: Array<{ hash: string; text: string }> = []
  let exportsPageQuery = false
  for (const tag of extraction.tags) {
    if (tag.kind === "page" && tag.exportName) exportsPageQuery = true
    // a document inside another one (`graphql(q, [graphql(fragment)])`) goes with the outer one
    if (extraction.tags.some((o) => o !== tag && o.start <= tag.start && tag.end <= o.end)) continue
    if (tag.kind === "static") {
      const local = `__goatly_sq_${tag.hash}`
      imports.add(`import ${local} from ${JSON.stringify(`${opts.virtualPrefix}${tag.hash}`)};`)
      staticQueries.push({ hash: tag.hash, text: tag.text })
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
    staticQueries,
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
          name === "html" ? "__GoatlyHtmlAttributes" : "__GoatlyBodyAttributes",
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
    `import { HtmlAttributes as __GoatlyHtmlAttributes, BodyAttributes as __GoatlyBodyAttributes } from ${JSON.stringify(headTagsModule)};\n`,
  )
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}

/**
 * What `require(x)` returns, given `import * as ns from x` (CommonJS, ESM and asset modules).
 * `"module.exports"` is not a named export: Node 24+ adds it to the namespace of every CommonJS
 * module (the same value as `default`), so counting it made a `module.exports = function` with
 * `__esModule` (Babel's `@babel/runtime` helpers) return the namespace instead of the function.
 */
const REQUIRE_INTEROP = `function __goatly_interop(ns) { if (ns && ns.default !== undefined && Object.keys(ns).filter((k) => k !== "default" && k !== "__esModule" && k !== "module.exports").length === 0) return ns.default; return ns && ns.__esModule ? ns : (ns && ns.default && typeof ns.default === "object" ? Object.assign({}, ns.default, ns) : ns) }`

/**
 * What `require(x)` of an ES module returns, given `import * as ns from x`: an object with the
 * module's exports and `__esModule`, as Rolldown builds it in production builds (`__toCommonJS`)
 * and webpack in Gatsby. `require("./logo.png").default` is the image's URL there, and
 * `require("./layout").default` the component. The interop above takes a module with only a default
 * export for a converted CommonJS module, and returns that export itself.
 */
const REQUIRE_ES_MODULE = `function __goatly_es_module(ns) { const m = Object.defineProperty({}, "__esModule", { value: true }); for (const k of Object.getOwnPropertyNames(ns)) if (k !== "__esModule") Object.defineProperty(m, k, { get: () => ns[k], enumerable: true }); return m }`

/**
 * What `require(x)` of a dependency's ES module returns: with exports other than `default`, the
 * object above, so that Babel's `_interopRequireDefault(require("outdent")).default` is the default
 * export, as with webpack. With only a default export, that export itself, as before: a package
 * whose `require` entry is CommonJS (`@babel/runtime/helpers/interopRequireDefault`, called as it is)
 * can be served from its ES module entry.
 */
const REQUIRE_ES_DEPENDENCY = `function __goatly_es_dependency(ns) { return Object.keys(ns).some((k) => k !== "default") ? __goatly_es_module(ns) : __goatly_interop(ns) }`

/**
 * Whether the dev server serves what `spec` resolves to as an ES module of its own: one of the
 * site's or its plugins', what Vite makes of a file that is no JavaScript (an image, `?raw`,
 * `?url`), or a module that a Vite plugin provides under a `\0` id. `"dependency"`: an ES module of
 * a dependency, in the browser. Not a CommonJS module it converts, nor a dependency in server
 * rendering (loaded by Node): those keep the interop above.
 */
export type ResolvesToEsModule = (
  spec: string,
) => boolean | "dependency" | Promise<boolean | "dependency">

/** the helper call that turns the namespace of each call's module into what `require` returns */
async function requireHelpers(
  calls: { spec: string }[],
  resolvesToEsModule: ResolvesToEsModule | undefined,
): Promise<{ helperOf: Map<string, string>; declarations: string }> {
  const helperOf = new Map<string, string>()
  for (const { spec } of calls) {
    if (helperOf.has(spec)) continue
    const esModule = resolvesToEsModule ? await resolvesToEsModule(spec) : false
    helperOf.set(
      spec,
      esModule === "dependency"
        ? "__goatly_es_dependency"
        : esModule
          ? "__goatly_es_module"
          : "__goatly_interop",
    )
  }
  const helpers = new Set(helperOf.values())
  const declarations = [REQUIRE_INTEROP]
  if (helpers.has("__goatly_es_module") || helpers.has("__goatly_es_dependency"))
    declarations.push(REQUIRE_ES_MODULE)
  if (helpers.has("__goatly_es_dependency")) declarations.push(REQUIRE_ES_DEPENDENCY)
  return { helperOf, declarations: declarations.join("\n") }
}

/**
 * Converts a CommonJS gatsby-browser / gatsby-ssr file (`exports.onRouteUpdate = ...`,
 * `require("./global.css")`) into ESM so Vite can serve it unbundled in development. Export names
 * found statically (`exports.a = `, `module.exports = { a, b }`) also become named exports, so
 * ESM modules can `import { a } from` it, as with bundlers.
 */
export async function transformCommonJsApiFile(
  code: string,
  file?: string,
  defines?: Record<string, string>,
  resolvesToEsModule?: ResolvesToEsModule,
): Promise<string | null> {
  const named = file
    ? getStaticExports(file, code).filter(
        (name) => /^[A-Za-z_$][\w$]*$/.test(name) && name !== "default" && name !== "__esModule",
      )
    : []
  const calls = findStaticRequires(code, file ?? "module.cjs", "commonjs", defines)
  if (!calls) return null // a syntax error: left to Vite's transform, which reports it
  const { helperOf, declarations } = await requireHelpers(calls, resolvesToEsModule)
  const imports: string[] = []
  const s = new MagicString(code)
  calls.forEach((call, i) => {
    const local = `__goatly_req_${i}`
    imports.push(`import * as ${local}__ns from ${JSON.stringify(call.spec)};`)
    imports.push(`const ${local} = ${helperOf.get(call.spec)}(${local}__ns);`)
    s.overwrite(call.start, call.end, local)
  })
  // a function body, as Node.js runs CommonJS: top-level `return` works and `this` is `exports`
  return `${imports.join("\n")}
${declarations}
const module = { exports: {} };
(function (exports, module) {
${s.toString()}
}).call(module.exports, module.exports, module);
export default module.exports;
${named.map((name, i) => `const __goatly_export_${i} = module.exports[${JSON.stringify(name)}];`).join("\n")}
${named.length ? `export { ${named.map((name, i) => `__goatly_export_${i} as ${name}`).join(", ")} };` : ""}
`
}

/**
 * Rewrites `require("x")` calls in an ES module (e.g. `import React from "react"` next to
 * `require("./global.css")` or `const logo = require("./logo.png")`, which webpack accepted) to
 * imports, so the module also runs unbundled in development, where `require` is not defined (in
 * the browser and in Vite's SSR module runner). Only calls with a static string are rewritten; the
 * imports are hoisted, so the required modules are evaluated before the module, not at the call.
 * Scopes that bind `require` themselves are left alone. A call gets what it gets in a production
 * build: of an ES module (`resolvesToEsModule`) an object with its exports, as `default` the URL
 * of an image; of a CommonJS module its `module.exports`.
 */
export async function transformRequireInEsm(
  code: string,
  id: string,
  defines?: Record<string, string>,
  resolvesToEsModule?: ResolvesToEsModule,
) {
  if (!/\brequire\s*\(/.test(code)) return null
  const file = id.split("?")[0]!
  const calls = findStaticRequires(code, file, "module", defines)
  if (!calls?.length) return null
  const { helperOf, declarations } = await requireHelpers(calls, resolvesToEsModule)
  const s = new MagicString(code)
  const locals = new Map<string, string>()
  const imports: string[] = []
  for (const call of calls) {
    let local = locals.get(call.spec)
    if (!local) {
      local = `__goatly_esm_req_${locals.size}`
      locals.set(call.spec, local)
      imports.push(`import * as ${local}__ns from ${JSON.stringify(call.spec)};`)
      imports.push(`const ${local} = ${helperOf.get(call.spec)}(${local}__ns);`)
    }
    s.overwrite(call.start, call.end, local)
  }
  s.prepend(`${imports.join("\n")}\n${declarations}\n`)
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}

/**
 * `import * as ns` of a converted CommonJS module, as Rolldown's `__toESM` builds it: the exports
 * object of a transpiled ES module (`__esModule`), else `module.exports`' own properties (also
 * non-enumerable ones, and its prototype's, e.g. a class instance's methods) plus `default`
 */
const CJS_NAMESPACE = `function __goatly_cjs_ns(m) { if (m && m.__esModule) return m; if (m === null || (typeof m !== "object" && typeof m !== "function")) return { default: m }; const ns = Object.create(Object.getPrototypeOf(m)); for (const k of Object.getOwnPropertyNames(m)) if (k !== "default") Object.defineProperty(ns, k, { get: () => m[k], enumerable: true }); Object.defineProperty(ns, "default", { value: m, enumerable: true }); return ns }`

/** What `cjsExports` tells about the CommonJS module an import resolves to. */
export interface CjsExports {
  /** the export names the dev server's conversion finds statically (named exports of the module) */
  names: string[]
  /** it sets `exports.__esModule` (compiled from ESM, e.g. by Babel or TypeScript) */
  esModule: boolean
}

/**
 * Rewrites imports of CommonJS modules in an ES module served unbundled in development (the
 * packages of plugins, which Vite does not pre-bundle, and their dependencies). The dev server
 * converts those CommonJS modules to ESM with `module.exports` as the default export and only the
 * export names it finds statically, so `import * as PropTypes from "prop-types"` (whose
 * `module.exports` is a function call) would get only `default`, and `import { a } from` a name set
 * dynamically would not link. Like webpack and Rolldown, a namespace import gets `module.exports`'
 * properties plus `default`, named imports of names the module doesn't export statically read
 * `module.exports`' properties, and the default import of a module compiled from ESM
 * (`__esModule`) is `exports.default`. Only those bindings become constants (initialized where the
 * import was); the others stay import bindings. Re-exports get the same (`export { a } from`,
 * `export * as ns from`: see `reexportOfCjs`). `cjsExports(spec)`: `null` when `spec` doesn't
 * resolve to such a CommonJS module.
 */
export async function transformCjsImportsInEsm(
  code: string,
  id: string,
  cjsExports: (spec: string) => Promise<CjsExports | null>,
): Promise<{ code: string; map: any } | null> {
  if (!/\bimport\s*(?:[\w$]+\s*(?:,|from\b)|[*{])|\bexport\s*[*{]/.test(code)) return null
  const file = id.split("?")[0]!
  let parsed: any
  try {
    parsed = parseSync(file, code, { lang: langFor(file), sourceType: "module" })
  } catch {
    return null
  }
  if (parsed.errors?.length) return null
  const s = new MagicString(code)
  const importedName = (sp: any) => sp.imported.name ?? sp.imported.value
  let changed = false
  for (const [i, stmt] of (parsed.program.body as any[]).entries()) {
    if (
      (stmt.type === "ExportNamedDeclaration" && stmt.source) ||
      (stmt.type === "ExportAllDeclaration" && stmt.exported)
    ) {
      const out = await reexportOfCjs(stmt, i, cjsExports)
      if (out) {
        s.overwrite(stmt.start, stmt.end, out)
        changed = true
      }
      continue
    }
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue
    const specifiers = (stmt.specifiers as any[]).filter((sp) => sp.importKind !== "type")
    const namespace = specifiers.find((sp) => sp.type === "ImportNamespaceSpecifier")
    // `import x from` and `import { default as x } from`: module.exports, or exports.default
    const defaults = specifiers.filter(
      (sp) =>
        sp.type === "ImportDefaultSpecifier" ||
        (sp.type === "ImportSpecifier" && importedName(sp) === "default"),
    )
    const named = specifiers.filter(
      (sp) => sp.type === "ImportSpecifier" && importedName(sp) !== "default",
    )
    if (!namespace && !named.length && !defaults.length) continue
    const target = await cjsExports(stmt.source.value)
    if (!target) continue
    const dynamic = named.filter((sp) => !target.names.includes(importedName(sp)))
    if (!namespace && !dynamic.length && !(target.esModule && defaults.length)) continue
    // the default export (module.exports): a binding of the import, under a name of its own when
    // the default import needs exports.default
    const liveDefault =
      !target.esModule && defaults.find((sp) => sp.type === "ImportDefaultSpecifier")
    const local = liveDefault ? liveDefault.local.name : `__goatly_cjs_${i}`
    const kept = named.filter((sp) => !dynamic.includes(sp))
    if (!target.esModule) kept.push(...defaults.filter((sp) => sp !== liveDefault))
    const keptList = kept.map((sp) =>
      importedName(sp) === sp.local.name
        ? sp.local.name
        : `${JSON.stringify(importedName(sp))} as ${sp.local.name}`,
    )
    let out = `import ${local}${keptList.length ? `, { ${keptList.join(", ")} }` : ""} from ${JSON.stringify(stmt.source.value)};`
    if (target.esModule)
      for (const sp of defaults) out += ` const ${sp.local.name} = ${local}.default;`
    if (namespace) out += ` const ${namespace.local.name} = __goatly_cjs_ns(${local});`
    if (dynamic.length) {
      const fields = dynamic.map((sp) => `${JSON.stringify(importedName(sp))}: ${sp.local.name}`)
      out += ` const { ${fields.join(", ")} } = ${local};`
    }
    // on the import's own lines, so the source map lines stay the same
    s.overwrite(stmt.start, stmt.end, out)
    changed = true
  }
  if (!changed) return null
  s.append(`\n${CJS_NAMESPACE}\n`)
  return { code: s.toString(), map: s.generateMap({ hires: "boundary", source: file }) }
}

const exportName = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name))

/**
 * A re-export of a converted CommonJS module, as `transformCjsImportsInEsm` rewrites its imports:
 * `export { a, default as b } from` (a barrel such as `export { Link, useTranslation } from
 * "gatsby-plugin-react-i18next"`) and `export * as ns from`. `null` when it can stay as it is.
 * (`export * from` gets the static names only: what a module sets at runtime can't be listed.)
 */
async function reexportOfCjs(
  stmt: any,
  i: number,
  cjsExports: (spec: string) => Promise<CjsExports | null>,
): Promise<string | null> {
  if (stmt.exportKind === "type") return null
  const specifiers =
    stmt.type === "ExportAllDeclaration"
      ? []
      : (stmt.specifiers as any[]).filter((sp) => sp.exportKind !== "type")
  if (stmt.type === "ExportNamedDeclaration" && !specifiers.length) return null
  const target = await cjsExports(stmt.source.value)
  if (!target) return null
  const source = JSON.stringify(stmt.source.value)
  const local = `__goatly_cjs_${i}`
  const name = (n: any) => n.name ?? n.value
  if (stmt.type === "ExportAllDeclaration")
    return `import ${local} from ${source}; const ${local}_ns = __goatly_cjs_ns(${local}); export { ${local}_ns as ${exportName(name(stmt.exported))} };`
  // names the converted module doesn't export (and exports.default of a module compiled from ESM)
  const read = specifiers.filter((sp) =>
    name(sp.local) === "default" ? target.esModule : !target.names.includes(name(sp.local)),
  )
  if (!read.length) return null
  const kept = specifiers.filter((sp) => !read.includes(sp))
  let out = `import ${local} from ${source};`
  if (kept.length) {
    const list = kept.map((sp) =>
      name(sp.local) === name(sp.exported)
        ? exportName(name(sp.local))
        : `${exportName(name(sp.local))} as ${exportName(name(sp.exported))}`,
    )
    out += ` export { ${list.join(", ")} } from ${source};`
  }
  const constants = read.map((sp, k) => [`${local}_${k}`, sp] as const)
  for (const [id, sp] of constants)
    out += ` const ${id} = ${local}[${JSON.stringify(name(sp.local))}];`
  out += ` export { ${constants.map(([id, sp]) => `${id} as ${exportName(name(sp.exported))}`).join(", ")} };`
  return out
}

const isRequireId = (n: any) => n?.type === "Identifier" && n.name === "require"

/**
 * The `require("x")` calls with a static string (or a template literal without expressions) that
 * refer to the global `require`, not to one a surrounding scope binds (a parameter, or a declaration
 * in the function or file outside nested functions; block scoping is not distinguished). `null` if
 * the code does not parse, or (for `"module"`) has no import/export statements.
 *
 * `require(NAME)` counts as static too when `defines` (Vite's `define`, which includes the
 * DefinePlugin definitions of `onCreateWebpackConfig`) replaces `NAME` with a string. That is what
 * gatsby-plugin-layout does: `require(GATSBY_LAYOUT_COMPONENT_PATH)`, with the path of the site's
 * layout component defined in its `onCreateWebpackConfig`. webpack substitutes definitions before
 * it resolves requires, and so does Rolldown in production builds; in develop the call is
 * converted here, before Vite's define replacement runs, so the name is looked up here.
 */
function findStaticRequires(
  code: string,
  file: string,
  sourceType: "module" | "commonjs",
  defines?: Record<string, string>,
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
            : arg.type === "Identifier"
              ? definedString(defines, arg.name)
              : null
      if (spec != null) calls.push({ start: node.start, end: node.end, spec })
    },
  })
  return calls
}

/**
 * The string that `defines` replaces `name` with (a definition's value is code, e.g.
 * `"\"/site/src/layout.js\""`), or null when `name` is not defined or not as a string literal. A
 * local binding of the same name is not looked for: Vite's and webpack's define replace by name
 * too, so such a module gets the definition in its other uses of the name as well. An absolute
 * Windows path (`require.resolve()` in gatsby-config gives one) gets forward slashes, which is what
 * Vite resolves as a file system path in an import.
 */
function definedString(defines: Record<string, string> | undefined, name: string): string | null {
  if (!defines || !Object.hasOwn(defines, name)) return null
  try {
    const value: unknown = JSON.parse(defines[name]!)
    if (typeof value !== "string") return null
    return /^[A-Za-z]:[\\/]/.test(value) ? slash(value) : value
  } catch {
    return null
  }
}
