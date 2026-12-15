import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import type {
  OxcError,
  ReactCompilerOptions as OxcReactCompilerOptions,
  TransformResult,
} from "oxc-transform-react"
import { store } from "../redux"
import { reporter } from "../reporter"
import { importModule } from "../loader/import-module"
import { findInstalledPackage } from "../info"
import { slash } from "../utils/paths"
import type { ReactCompilerConfig } from "../types"

/**
 * React Compiler without Babel: the `reactCompiler` option of gatsby-config, or
 * `babel-plugin-react-compiler` in the site's Babel config (`.babelrc`, `babel.config.*`) or
 * registered with `setBabelPlugin`, runs Oxc's Rust port of React Compiler (the optional peer
 * dependency `oxc-transform-react`) on the site's sources, before their JSX is compiled.
 */

const BABEL_PLUGIN_RE = /(^|[\\/])babel-plugin-react-compiler([\\/]|$)/
const BABEL_PLUGIN_NAMES = new Set(["babel-plugin-react-compiler", "react-compiler"])

/** where the options came from, for messages */
export type ReactCompilerSource = "gatsby-config" | "setBabelPlugin" | string

export interface ResolvedReactCompiler {
  /** options passed to Oxc for client (browser) modules */
  options: OxcReactCompilerOptions
  /** "client": compiled everywhere; "ssr": server modules get SSR output; "lint": only diagnostics */
  outputMode: "client" | "ssr" | "lint"
  reportDiagnostics: boolean
  /** a `sources` function of the config (Oxc only takes strings) */
  sourcesFilter?: (filename: string) => boolean
  source: ReactCompilerSource
}

const OPTION_KEYS = [
  "compilationMode",
  "panicThreshold",
  "target",
  "gating",
  "dynamicGating",
  "outputMode",
  "reportDiagnostics",
  "eslintSuppressionRules",
  "flowSuppressions",
  "ignoreUseNoForget",
  "customOptOutDirectives",
  "sources",
  "environment",
] as const

const ENUMS: Record<string, readonly string[]> = {
  compilationMode: ["infer", "syntax", "annotation", "all"],
  panicThreshold: ["none", "critical_errors", "all_errors"],
  target: ["17", "18", "19"],
  outputMode: ["client", "ssr", "lint"],
}

const isPlainObject = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === "object" && !Array.isArray(v)
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string")

/** Problems of a `reactCompiler` option in gatsby-config (empty when it is valid). */
export function validateReactCompilerConfig(value: unknown): string[] {
  if (value === undefined || typeof value === "boolean") return []
  if (!isPlainObject(value))
    return [`"reactCompiler" must be true, false or an object of React Compiler options`]
  const problems: string[] = []
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const v = value[key]
    if (v !== undefined && !allowed.includes(String(v)))
      problems.push(
        `"reactCompiler.${key}" must be one of ${allowed.map((a) => `"${a}"`).join(", ")}, got ${JSON.stringify(v)}`,
      )
  }
  for (const key of ["eslintSuppressionRules", "customOptOutDirectives"])
    if (value[key] !== undefined && !isStringArray(value[key]))
      problems.push(`"reactCompiler.${key}" must be an array of strings`)
  if (
    value.sources !== undefined &&
    typeof value.sources !== "function" &&
    !isStringArray(value.sources)
  )
    problems.push(`"reactCompiler.sources" must be an array of strings or a function`)
  for (const key of ["gating", "dynamicGating", "environment"])
    if (value[key] !== undefined && !isPlainObject(value[key]))
      problems.push(`"reactCompiler.${key}" must be an object`)
  if (
    isPlainObject(value.gating) &&
    (typeof value.gating.source !== "string" ||
      typeof value.gating.importSpecifierName !== "string")
  )
    problems.push(`"reactCompiler.gating" needs a "source" and an "importSpecifierName"`)
  if (isPlainObject(value.dynamicGating) && typeof value.dynamicGating.source !== "string")
    problems.push(`"reactCompiler.dynamicGating" needs a "source"`)
  return problems
}

/** Option keys of a `reactCompiler` object that are not React Compiler options of Oxc. */
export function unknownReactCompilerKeys(value: unknown): string[] {
  if (!isPlainObject(value)) return []
  return Object.keys(value).filter((k) => !(OPTION_KEYS as readonly string[]).includes(k))
}

/**
 * Maps the options of `babel-plugin-react-compiler` to the `reactCompiler` option. Options Oxc's
 * port has no equivalent for (e.g. `logger`, function-valued environment settings) are returned in
 * `ignored`. `noEmit: true` becomes `outputMode: "lint"`.
 */
export function fromBabelPluginOptions(babel: Record<string, any> = {}): {
  config: ReactCompilerConfig
  ignored: string[]
} {
  const config: Record<string, any> = {}
  const ignored: string[] = []
  for (const [key, value] of Object.entries(babel)) {
    if (value === undefined || value === null) continue
    if (key === "noEmit") {
      if (value === true && babel.outputMode === undefined) config.outputMode = "lint"
      continue
    }
    if (key === "environment" && isPlainObject(value)) {
      const env: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value)) {
        if (typeof v === "function") ignored.push(`environment.${k}`)
        else env[k] = v
      }
      config.environment = env
      continue
    }
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      ignored.push(key)
      continue
    }
    config[key] = value
  }
  // a numeric target (e.g. target: 18) works in Babel's schema too
  if (typeof config.target === "number") config.target = String(config.target)
  // babel-plugin-react-compiler reports through its `logger`, which has no equivalent here
  return { config: config as ReactCompilerConfig, ignored }
}

/** `[name, options]` of a Babel plugin entry, when it is babel-plugin-react-compiler */
function matchBabelEntry(entry: unknown): Record<string, any> | null {
  const [name, options] = Array.isArray(entry) ? entry : [entry, undefined]
  if (typeof name !== "string") return null
  if (!BABEL_PLUGIN_NAMES.has(name) && !BABEL_PLUGIN_RE.test(name)) return null
  return isPlainObject(options) ? options : {}
}

/**
 * Options of `babel-plugin-react-compiler` registered via `setBabelPlugin` for `stage` (merged in
 * order); without one for `stage`, another stage's apply (as for styled-components).
 */
export function findReactCompilerBabelRegistration(stage: string): Record<string, any> | null {
  const stages: Record<string, { plugins?: any[] }> = store.getState().babelrc.stages
  const candidates = [stage, ...Object.keys(stages).filter((s) => s !== stage)]
  for (const s of candidates) {
    const matches = (stages[s]?.plugins ?? []).filter(
      (p) => typeof p?.name === "string" && BABEL_PLUGIN_RE.test(p.name),
    )
    if (matches.length) return Object.assign({}, ...matches.map((p) => p.options ?? {}))
  }
  return null
}

/** Babel's config files, in the order Babel looks for them in the site's root */
const BABEL_CONFIG_FILES = [
  "babel.config.js",
  "babel.config.cjs",
  "babel.config.mjs",
  "babel.config.json",
  ".babelrc",
  ".babelrc.js",
  ".babelrc.cjs",
  ".babelrc.mjs",
  ".babelrc.json",
]

/** a stand-in for Babel's config API, for function configs (`module.exports = (api) => ...`) */
function babelApiStub(envName: string) {
  const cache: any = () => undefined
  cache.forever = cache.never = () => undefined
  cache.using = (fn: () => unknown) => fn()
  cache.invalidate = (fn: () => unknown) => fn()
  return {
    version: "7.0.0",
    cache,
    env: (match?: string | string[] | ((env: string) => boolean)) =>
      match === undefined
        ? envName
        : typeof match === "function"
          ? match(envName)
          : ([] as string[]).concat(match).includes(envName),
    caller: () => undefined,
    assertVersion: () => undefined,
  }
}

/** plugins of a Babel config object, including those of `env[envName]` */
function babelConfigPlugins(config: unknown, envName: string): unknown[] {
  if (!isPlainObject(config)) return []
  const plugins = Array.isArray(config.plugins) ? config.plugins : []
  const envPlugins = config.env?.[envName]?.plugins
  return Array.isArray(envPlugins) ? [...plugins, ...envPlugins] : plugins
}

/**
 * Options of `babel-plugin-react-compiler` in the site's Babel config file (Gatsby uses the site's
 * `.babelrc` or `babel.config.*`), or null without one. Top-level `plugins` and those of
 * `env.development`/`env.production` count; `overrides` are not read.
 */
export async function findReactCompilerInBabelConfig(
  directory: string,
  stage: string,
): Promise<{ file: string; options: Record<string, any> } | null> {
  const envName =
    process.env.BABEL_ENV || (stage.startsWith("build") ? "production" : "development")
  for (const name of BABEL_CONFIG_FILES) {
    const file = path.join(directory, name)
    if (!fs.existsSync(file)) continue
    let config: unknown
    try {
      if (name === ".babelrc" || name.endsWith(".json"))
        config = JSON.parse(fs.readFileSync(file, "utf8"))
      else {
        const mod = await importModule(file)
        config = mod?.default ?? mod
        if (typeof config === "function") config = await config(babelApiStub(envName))
      }
    } catch (e) {
      reporter.verbose(`React Compiler: could not read "${file}": ${(e as Error).message}`)
      continue
    }
    for (const entry of babelConfigPlugins(config, envName)) {
      const options = matchBabelEntry(entry)
      if (options) return { file, options }
    }
  }
  return null
}

/**
 * The React version React Compiler targets: the installed `react` (17, 18 or 19+), or 19 with
 * another renderer (Redact provides `react/compiler-runtime`).
 */
export function detectReactCompilerTarget(
  directory: string,
  rendererName: string,
): "17" | "18" | "19" {
  if (rendererName !== "react") return "19"
  const version = findInstalledPackage(directory, "react")?.version
  if (!version) return "19"
  const major = Number.parseInt(version ?? "", 10)
  if (major <= 17) return "17"
  if (major === 18) return "18"
  return "19"
}

/** Normalizes the effective options (gatsby-config or Babel) into what the transform uses. */
export function resolveReactCompilerOptions(
  config: true | ReactCompilerConfig,
  ctx: { stage: string; target: "17" | "18" | "19"; source: ReactCompilerSource },
): ResolvedReactCompiler {
  const c: ReactCompilerConfig = config === true ? {} : config
  const outputMode = c.outputMode ?? "client"
  const { sources, reportDiagnostics } = c
  const rest: Record<string, unknown> = {}
  for (const key of OPTION_KEYS)
    if (!["sources", "reportDiagnostics", "outputMode"].includes(key) && c[key] !== undefined)
      rest[key] = c[key]
  const options: OxcReactCompilerOptions = {
    ...(rest as OxcReactCompilerOptions),
    target: c.target ?? ctx.target,
    // a function decides alone ("" is in every path; Oxc's default would skip node_modules)
    ...(Array.isArray(sources)
      ? { sources }
      : typeof sources === "function"
        ? { sources: [""] }
        : {}),
  }
  return {
    options,
    outputMode,
    reportDiagnostics: reportDiagnostics ?? outputMode === "lint",
    sourcesFilter: typeof sources === "function" ? sources : undefined,
    source: ctx.source,
  }
}

type OxcTransformReact = typeof import("oxc-transform-react")
let loaded: Promise<OxcTransformReact> | undefined

/** Loads `oxc-transform-react` from goatly's dependencies or the site's. */
function loadOxcTransformReact(directory: string): Promise<OxcTransformReact> {
  return (loaded ??= (async () => {
    for (const base of [import.meta.url, path.join(directory, "package.json")]) {
      let resolved: string
      try {
        resolved = createRequire(base).resolve("oxc-transform-react")
      } catch {
        continue
      }
      return import(pathToFileURL(resolved).href) as Promise<OxcTransformReact>
    }
    loaded = undefined
    throw new Error("oxc-transform-react is not installed")
  })())
}

/**
 * Whether `react-compiler-runtime` (needed with React 17/18) is installed for the site: looked up in
 * node_modules like Vite resolves the site's imports (not NODE_PATH).
 */
function hasCompilerRuntimePackage(directory: string): boolean {
  return !!findInstalledPackage(directory, "react-compiler-runtime")
}

let announced = false

/**
 * The React Compiler setup for `stage`: from the `reactCompiler` option of gatsby-config, else
 * from `babel-plugin-react-compiler` in Babel's config (`setBabelPlugin`, `.babelrc`,
 * `babel.config.*`). Null when React Compiler is off. Panics when `oxc-transform-react` (or, for
 * React 17/18, `react-compiler-runtime`) is missing.
 */
export async function resolveReactCompiler(
  stage: string,
  rendererName: string,
): Promise<ResolvedReactCompiler | null> {
  const { config, program } = store.getState()
  const directory = program.directory
  let effective: true | ReactCompilerConfig | null = null
  let source: ReactCompilerSource = "gatsby-config"
  if (config.reactCompiler !== undefined) {
    if (config.reactCompiler === false) return null
    effective = config.reactCompiler
  } else {
    const registered = findReactCompilerBabelRegistration(stage)
    const fromFile = registered ? null : await findReactCompilerInBabelConfig(directory, stage)
    const babelOptions = registered ?? fromFile?.options
    if (!babelOptions) return null
    source = registered ? "setBabelPlugin" : path.basename(fromFile!.file)
    const { config: mapped, ignored } = fromBabelPluginOptions(babelOptions)
    const problems = validateReactCompilerConfig(mapped)
    if (problems.length)
      reporter.panic(
        `Invalid babel-plugin-react-compiler options (${source}):\n- ${problems.join("\n- ")}`,
      )
    if (ignored.length && !announced)
      reporter.warn(
        `React Compiler: the babel-plugin-react-compiler options ${ignored.map((k) => `"${k}"`).join(", ")} (${source}) have no equivalent in Oxc's React Compiler and are ignored.`,
      )
    effective = mapped
  }
  const target = detectReactCompilerTarget(directory, rendererName)
  const resolved = resolveReactCompilerOptions(effective, { stage, target, source })

  try {
    await loadOxcTransformReact(directory)
  } catch {
    reporter.panic(
      `React Compiler is enabled (${source}), and goatly runs it with Oxc's port instead of Babel: install the "oxc-transform-react" package (e.g. npm install -D oxc-transform-react).`,
    )
  }
  const effectiveTarget = resolved.options.target
  if (
    resolved.outputMode !== "lint" &&
    (effectiveTarget === "17" || effectiveTarget === "18") &&
    !hasCompilerRuntimePackage(directory)
  )
    reporter.panic(
      `React Compiler targets React ${effectiveTarget}, whose compiled components import "react-compiler-runtime": install it (e.g. npm install react-compiler-runtime).`,
    )
  if (!announced) {
    announced = true
    reporter.info(
      `React Compiler (Oxc, experimental) is on (${source}): target React ${effectiveTarget}, ${
        resolved.outputMode === "lint"
          ? "lint only (the code is left unchanged)"
          : `${resolved.outputMode} output`
      }`,
    )
  }
  return resolved
}

/** for tests */
export function resetReactCompilerState() {
  announced = false
  reported.clear()
}

/** the diagnostics last reported per file, so that each change is reported once */
const reported = new Map<string, string>()

/** Formats one Oxc diagnostic for the terminal. */
function formatDiagnostic(error: OxcError): string {
  return (error.codeframe ?? `${error.message}${error.helpMessage ? `\n${error.helpMessage}` : ""}`)
    .replace(/^\n+/, "")
    .trimEnd()
}

const isCompilerDiagnostic = (e: OxcError) =>
  (e.codeframe ?? "").includes("react-compiler") || e.message.includes("React Compiler")

export interface ReactCompilerTransform {
  /**
   * Compiles `code` of `file` (JSX left in place), with a source map unless `sourcemap` is false
   * (for a build that writes none). Returns null for files React Compiler leaves alone and in
   * lint mode. Throws for fatal React Compiler errors (`panicThreshold`).
   */
  (
    code: string,
    file: string,
    isServer: boolean,
    sourcemap?: boolean,
  ): { code: string; map?: any } | null
}

/**
 * What the client and the server build of a bundle compiled for each other (see
 * `createReactCompilerTransform`): the compiled code by a digest of what it depends on, `null`
 * for a file that stays as it is.
 */
export type SharedReactCompilations = Map<string, Buffer | null>

/**
 * The transform of the `goatly` Vite plugin, for files it decided are the site's sources.
 *
 * `shared`, for the client and the server build of a bundle: they run in one process and compile
 * the same files, as a rule with the same options, which takes about 2 ms for a 3 kB file each
 * time. With the same `shared`, the build that gets to a file first compiles it, and the other
 * build takes the result instead of compiling the file again (`transformSync` blocks the thread
 * that the hooks of both builds run on, so no build asks for a file while the other compiles it).
 * Not with `outputMode: "ssr"`, where the server build's output is another one, nor for results
 * with a source map: only code is held (as strings with their maps and their sources, the results
 * raised the peak memory of the bundler's process by 15%; maps as Buffers were not measured).
 *
 * A result is deleted when it is taken, so `shared` holds at most one result per module and
 * build: the compiled code of the site's sources when one build is that far ahead of the other,
 * and of both builds if they compile with other options or get other code (nothing is taken
 * then). It waits as a Buffer, outside the JavaScript heap: as strings, the results of 2,000
 * components of 6 kB raised that peak memory by 5%, as Buffers by 1%.
 */
export async function createReactCompilerTransform(
  resolved: ResolvedReactCompiler,
  directory: string,
  shared?: SharedReactCompilations,
): Promise<ReactCompilerTransform> {
  const { transformSync } = await loadOxcTransformReact(directory)
  const outputFor = (isServer: boolean) =>
    resolved.outputMode === "lint"
      ? "lint"
      : isServer && resolved.outputMode === "ssr"
        ? "ssr"
        : "client"
  // What a result depends on, with the file and its code: the stages' options can differ (their
  // Babel settings). `sourcesFilter`, a function, is not in it: each build asks its own before it
  // looks a result up.
  const optionsKey = shared && JSON.stringify(resolved)
  const compile = (code: string, file: string, isServer: boolean, sourcemap: boolean) => {
    const lang = /\.(m|c)?js$/.test(file) ? "jsx" : undefined
    const outputMode = outputFor(isServer)
    const result: TransformResult = transformSync(file, code, {
      lang,
      sourcemap,
      jsx: "preserve",
      reactCompiler: {
        ...resolved.options,
        outputMode,
        reportDiagnostics: resolved.reportDiagnostics,
      },
    })
    if (result.fatal) {
      // syntax errors: left to Vite's own transform, which reports them as usual
      if (!result.errors.some(isCompilerDiagnostic)) return null
      throw new Error(
        `React Compiler failed on ${file}:\n${result.errors.map(formatDiagnostic).join("\n\n")}`,
      )
    }
    if (resolved.reportDiagnostics) {
      const diagnostics = result.errors.filter(isCompilerDiagnostic)
      const signature = diagnostics.map(formatDiagnostic).join("\n\n")
      if ((reported.get(file) ?? "") !== signature) {
        reported.set(file, signature)
        if (signature) {
          const rel = slash(path.relative(directory, file)) || file
          reporter.warn(
            `React Compiler: ${diagnostics.length} diagnostic${diagnostics.length === 1 ? "" : "s"} in ${rel}\n${signature}`,
          )
        }
      }
    }
    if (outputMode === "lint") return null
    // nothing memoized: keep the original, so that Vite compiles its TypeScript with the
    // tsconfig as usual (SSR output has no memo cache, so it's always used)
    if (outputMode === "client" && !/compiler-runtime["']/.test(result.code)) return null
    return { code: result.code, map: result.map }
  }
  return (code, file, isServer, sourcemap = true) => {
    if (file.endsWith(".d.ts")) return null
    if (resolved.sourcesFilter && !resolved.sourcesFilter(file)) return null
    if (!shared || sourcemap || resolved.outputMode === "ssr")
      return compile(code, file, isServer, sourcemap)
    const key = crypto
      .createHash("sha1")
      .update(`${optionsKey}\0${file}\0`)
      .update(code)
      .digest("base64")
    const held = shared.get(key)
    if (held !== undefined) {
      shared.delete(key)
      return held && { code: held.toString() }
    }
    const result = compile(code, file, isServer, false)
    shared.set(key, result && Buffer.from(result.code))
    return result
  }
}
