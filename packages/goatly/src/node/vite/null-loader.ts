import { isBuiltin } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"

/**
 * A webpack rule condition (`test`, `include`, `exclude`, `resource`): a RegExp, an absolute path
 * prefix, a function of the path, an array of conditions (any of them) or an object of
 * `and`/`or`/`not` (and the nested `test`/`include`/`exclude` of `resource: { ... }`).
 */
type Condition = unknown

/** The conditions of a webpack rule that uses the null loader. */
export interface NullRule {
  test?: Condition
  include?: Condition
  exclude?: Condition
  resource?: Condition
}

/** The webpack stages whose null-loader rules apply to the server (SSR) environment. */
const SSR_STAGES = new Set(["build-html", "develop-html"])
export const isSsrStage = (stage: string) => SSR_STAGES.has(stage)

const NULL_LOADER_RE = /(^|[\\/])null(-loader)?([\\/](dist[\\/])?(index|cjs)(\.c?js)?)?$/

/**
 * Is `entry` (a rule's `loader` or one of its `use` entries) webpack's null-loader? That is what
 * Gatsby's `loaders.null()` gives (`{ loader: require.resolve("null-loader") }`; goatly's helper
 * gives `{ loader: "null" }`), the string "null-loader" or a resolved path to it.
 */
function isNullLoader(entry: unknown): boolean {
  if (typeof entry === "string") return NULL_LOADER_RE.test(entry)
  if (entry && typeof entry === "object" && "loader" in entry)
    return typeof entry.loader === "string" && NULL_LOADER_RE.test(entry.loader)
  return false
}

/**
 * Does the rule only use the null loader? `use` may be a loader, an array of them (a rule that
 * also runs other loaders is not a null rule: their output would be thrown away anyway, but goatly
 * cannot tell what the others are for), and older configs use `loader` or `loaders`.
 */
function usesNullLoader(rule: Record<string, unknown>): boolean {
  const use = rule.use ?? rule.loader ?? rule.loaders
  const entries = Array.isArray(use) ? use : [use]
  return entries.length > 0 && entries.every(isNullLoader)
}

/**
 * Rule keys that narrow down where a rule applies in ways goatly doesn't translate (the importing
 * module, the query, nested rules, ...). A null rule with one of them is skipped: applied without
 * them, it would empty more modules than in webpack.
 */
const UNSUPPORTED_RULE_KEYS = [
  "issuer",
  "issuerLayer",
  "resourceQuery",
  "resourceFragment",
  "mimetype",
  "descriptionData",
  "dependency",
  "compiler",
  "scheme",
  "with",
  "assert",
  "layer",
  "oneOf",
  "rules",
]

/** The rules of a webpack config's module.rules (nested arrays flattened). */
export function webpackRules(webpackConfig: unknown): unknown[] {
  const rules = (webpackConfig as { module?: { rules?: unknown } } | undefined)?.module?.rules
  return Array.isArray(rules) ? rules.flat(Infinity) : []
}

/**
 * The rules of a webpack config (what onCreateWebpackConfig's `setWebpackConfig` and
 * `replaceWebpackConfig` collected) that replace modules by an empty one with webpack's
 * null-loader, typically to keep a browser-only library out of SSR. Only their conditions are
 * kept; rules without any condition (they would null every module), rules with conditions goatly
 * doesn't translate (UNSUPPORTED_RULE_KEYS) and other loaders are skipped.
 */
export function nullLoaderRules(webpackConfig: unknown): NullRule[] {
  const out: NullRule[] = []
  for (const rule of webpackRules(webpackConfig)) {
    if (!rule || typeof rule !== "object" || !usesNullLoader(rule as Record<string, unknown>))
      continue
    if (UNSUPPORTED_RULE_KEYS.some((key) => key in rule)) continue
    const { test, include, exclude, resource } = rule as NullRule
    if (test === undefined && include === undefined && resource === undefined) continue
    out.push({ test, include, exclude, resource })
  }
  return out
}

/**
 * Does `file` meet the webpack condition? Like webpack, a string is a path prefix, a function gets
 * the path and an array matches when any of its conditions does.
 */
export function matchesCondition(condition: Condition, file: string): boolean {
  if (condition instanceof RegExp) {
    // (a global or sticky RegExp keeps its position between calls)
    condition.lastIndex = 0
    return condition.test(file)
  }
  if (typeof condition === "string") return file.startsWith(condition)
  if (typeof condition === "function") return !!condition(file)
  if (Array.isArray(condition)) return condition.some((c) => matchesCondition(c, file))
  if (condition && typeof condition === "object") {
    const c = condition as Record<string, unknown>
    // (an object without any of these, or with others, matches nothing rather than everything)
    if (!CONDITION_KEYS.some((key) => c[key] !== undefined)) return false
    if (Object.keys(c).some((key) => !CONDITION_KEYS.includes(key))) return false
    if (c.and !== undefined && ![c.and].flat().every((x) => matchesCondition(x, file))) return false
    if (c.or !== undefined && !matchesCondition(c.or, file)) return false
    if (c.not !== undefined && matchesCondition(c.not, file)) return false
    return matchesRule(c as NullRule, file)
  }
  return false
}

const CONDITION_KEYS = ["and", "or", "not", "test", "include", "exclude", "resource"]

function matchesRule(rule: NullRule, file: string): boolean {
  if (rule.test !== undefined && !matchesCondition(rule.test, file)) return false
  if (rule.include !== undefined && !matchesCondition(rule.include, file)) return false
  if (rule.exclude !== undefined && matchesCondition(rule.exclude, file)) return false
  if (rule.resource !== undefined && !matchesCondition(rule.resource, file)) return false
  return true
}

/**
 * Does one of the rules match the module at `file` (a resolved path or a `file://` URL)? Webpack
 * matches the path the module resolved to, with the platform's separators: on Windows, the
 * forward-slash form Vite uses is tried as well, so both `/node_modules\/foo/` and
 * `/node_modules[\\/]foo/` work everywhere.
 */
export function matchesNullRules(rules: NullRule[], file: string): boolean {
  if (rules.length === 0) return false
  if (file.startsWith("file:")) {
    try {
      file = fileURLToPath(file)
    } catch {
      return false
    }
  }
  const clean = file.split("?")[0]!
  const candidates = new Set([clean, path.normalize(clean), clean.replaceAll("\\", "/")])
  return rules.some((rule) => [...candidates].some((c) => matchesRule(rule, c)))
}

/** `node:fs`, `virtual:x`, `https://…`, but not a Windows path (`C:\…`) */
const SCHEME_RE = /^[\w-]{2,}:/
/** a package import ("scrollreveal", "@scope/pkg/sub"), not a path */
const BARE_RE = /^(?![a-zA-Z]:)[\w@]/

/**
 * Does a rule that has a `test` only match the import specifier itself (e.g. `test:
 * /scrollreveal/` and `import ScrollReveal from "scrollreveal"`)? Then the module is replaced
 * without resolving it, which also covers browser-only packages that don't resolve for SSR at all
 * (an `exports` map with only a "browser" condition). Rules with `include`/`exclude`/`resource`
 * are about paths, so they only see the resolved path.
 */
function matchesSpecifier(rules: NullRule[], specifier: string): boolean {
  if (!BARE_RE.test(specifier)) return false
  return rules.some(
    (rule) =>
      rule.test !== undefined &&
      rule.include === undefined &&
      rule.exclude === undefined &&
      rule.resource === undefined &&
      matchesCondition(rule.test, specifier),
  )
}

export const NULL_MODULE_ID = "\0goatly:null-module"
export const NULL_LOADER_PLUGIN = "goatly:webpack-null-loader"

export interface NullLoaderRules {
  /** rules for the browser bundle (stages develop and build-javascript) */
  client: NullRule[]
  /** rules for SSR (stages develop-html and build-html) */
  server: NullRule[]
}

export interface NullLoaderPluginApi {
  /** Is the module at `file` (a path or `file://` URL) replaced in the environment? */
  isNullModule(consumer: "client" | "server", file: string): boolean
}

/**
 * The null-loader rules of onCreateWebpackConfig as a Vite plugin: imports whose specifier or
 * resolved path matches a rule of the environment's stage (server: develop-html/build-html,
 * client: develop/build-javascript) resolve to an empty module instead.
 *
 * The empty module behaves like null-loader's: the default import is an empty object and named
 * imports are `undefined`. For the Rolldown builds it is CommonJS (`module.exports = {}`), whose
 * named imports Rolldown resolves as properties instead of failing on missing exports. Vite's dev
 * module runner turns imports into property reads of the namespace, so there an ES module with
 * only a default export does the same. (Native ES modules in the browser during develop do fail
 * on a missing named export: null rules for the client stage only support the default import
 * there.)
 *
 * Dev SSR loads node_modules packages with Node (externals) without asking the plugins: the dev
 * SSR runner asks `api.isNullModule` for those (see develop/ssr-runner.ts).
 */
export function nullLoaderPlugin(rules: NullLoaderRules): Plugin<NullLoaderPluginApi> | null {
  if (rules.client.length === 0 && rules.server.length === 0) return null
  let isDev = false
  return {
    name: NULL_LOADER_PLUGIN,
    enforce: "pre",
    api: {
      isNullModule: (consumer, file) => matchesNullRules(rules[consumer], file),
    },
    configResolved(config) {
      isDev = config.command === "serve"
    },
    resolveId: {
      order: "pre",
      async handler(source, importer, options) {
        if (source === NULL_MODULE_ID) return source
        // (Node builtins, virtual and `scheme:` ids are no files that webpack would have bundled)
        if (source.startsWith("\0") || importer === undefined) return null
        if (isBuiltin(source) || SCHEME_RE.test(source)) return null
        const envRules = rules[this.environment.config.consumer]
        if (envRules.length === 0) return null
        if (matchesSpecifier(envRules, source)) return NULL_MODULE_ID
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
        if (!resolved || resolved.external || resolved.id.startsWith("\0")) return resolved
        return matchesNullRules(envRules, resolved.id) ? NULL_MODULE_ID : resolved
      },
    },
    load: {
      filter: { id: /^\0goatly:null-module$/ },
      handler(id) {
        if (id !== NULL_MODULE_ID) return null
        return isDev
          ? "// empty (null-loader)\nexport default {}\n"
          : "// empty (null-loader)\nmodule.exports = {}\n"
      },
    },
  }
}

/**
 * What dev SSR gets for an external that a null rule replaces: an empty object as the default
 * export and `undefined` for every named import. (Vite's module runner checks that named imports
 * of an external exist with `in`, so every name has to be there.)
 */
export function nullModuleNamespace(): Record<string, unknown> {
  const empty = {}
  return new Proxy(Object.create(null), {
    has: () => true,
    get: (_t, key) =>
      key === "default" ? empty : key === Symbol.toStringTag ? "Module" : undefined,
  })
}
