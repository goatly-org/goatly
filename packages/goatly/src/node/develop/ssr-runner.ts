import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { createServerModuleRunner, type DevEnvironment } from "vite"
import { ESModulesEvaluator, type ModuleRunner } from "vite/module-runner"
import {
  NULL_LOADER_PLUGIN,
  nullModuleNamespace,
  type NullLoaderPluginApi,
} from "../vite/null-loader"

const nodeRequire = createRequire(import.meta.url)

/**
 * Is `ns` what Node's `import()` returned for a CommonJS file? Vite externalizes dependencies as
 * `file://` URLs, and Node loads CommonJS through its CommonJS loader, whose cache then holds the
 * module – with `module.exports` as the namespace's default. Native ES modules aren't there (and
 * Bun, which applies this interop itself, gives another default).
 */
function isCommonJsNamespace(url: string, ns: any): boolean {
  if (!url.startsWith("file:")) return false
  let file: string
  try {
    file = fileURLToPath(url)
  } catch {
    return false
  }
  const cached = nodeRequire.cache[file]
  return cached !== undefined && cached.exports === ns?.default
}

/**
 * Applies webpack-style CommonJS interop to the namespace Node returns for a CommonJS external
 * (see isCommonJsNamespace – ES modules are left as they are), so dev SSR
 * accepts the same imports as Gatsby's webpack and the production build (bundled, `ssr.noExternal: true`):
 *
 * - default import: Node yields `module.exports`. For CommonJS compiled from ESM
 *   (`exports.__esModule = true; exports.default = ...`, e.g. styled-components 5) webpack resolved
 *   it to `exports.default` (otherwise `styled.div is not a function`).
 * - named imports: Node only exposes the names its static lexer detects, so re-exports via
 *   `require()` (e.g. `@apollo/client/main.cjs`) are missing ("Named export 'ApolloProvider' not
 *   found"). webpack allowed any property of `module.exports`.
 */
export function interopExternalNamespace(ns: any): any {
  const cjs = ns?.default
  if (cjs == null || (typeof cjs !== "object" && typeof cjs !== "function")) return ns
  const esModule = !!cjs.__esModule
  const unwrapDefault = esModule && "default" in cjs
  const missing = Object.keys(cjs).filter(
    (k) => k !== "default" && k !== "__esModule" && !(k in ns),
  )
  if (!unwrapDefault && missing.length === 0) return ns
  // Getters instead of copies: getters on `module.exports` (lazy re-exports, optional
  // dependencies) only run when the name is used, and later changes to the exports show.
  const out: Record<PropertyKey, unknown> = Object.create(null)
  const define = (key: string, get: () => unknown) =>
    Object.defineProperty(out, key, { enumerable: true, get })
  for (const key of missing) define(key, () => cjs[key])
  for (const key of Object.keys(ns))
    if (!(unwrapDefault && key === "default")) define(key, () => ns[key])
  if (unwrapDefault) define("default", () => cjs.default)
  Object.defineProperty(out, Symbol.toStringTag, { value: "Module" })
  return Object.freeze(out)
}

/** The namespace dev SSR gets for an external: interop for CommonJS, ES modules unchanged. */
export function externalNamespace(url: string, ns: any): any {
  return isCommonJsNamespace(url, ns) ? interopExternalNamespace(ns) : ns
}

class InteropEvaluator extends ESModulesEvaluator {
  constructor(private readonly isNullModule?: (file: string) => boolean) {
    super()
  }

  override async runExternalModule(filepath: string): Promise<any> {
    // onCreateWebpackConfig's null-loader rules for develop-html: Vite resolves externals
    // without the plugins, so they are replaced here, before Node imports them
    // (only files: Node builtins and data: URLs are no modules webpack would have bundled)
    if (filepath.startsWith("file:") && this.isNullModule?.(filepath)) return nullModuleNamespace()
    return externalNamespace(filepath, await super.runExternalModule(filepath))
  }
}

/**
 * Module runner for dev SSR: Vite's default runner, plus CommonJS default-import interop for
 * externals, and the null-loader rules (vite/null-loader.ts) for them.
 */
export function createDevSsrRunner(environment: DevEnvironment): ModuleRunner {
  const nullLoader = environment.config.plugins.find((p) => p.name === NULL_LOADER_PLUGIN)
  const api = nullLoader?.api as NullLoaderPluginApi | undefined
  const isNullModule = api && ((file: string) => api.isNullModule("server", file))
  return createServerModuleRunner(environment, {
    evaluator: new InteropEvaluator(isNullModule),
    // (Vite's default relies on process.setSourceMapsEnabled, which Bun has but does not apply to
    // the runner's code: this maps the stacks of errors on both)
    sourcemapInterceptor: "prepareStackTrace",
  })
}
