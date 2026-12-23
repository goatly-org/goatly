import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { createServerModuleRunner, type DevEnvironment } from "vite"
import {
  ESModulesEvaluator,
  EvaluatedModules,
  ssrImportKey,
  ssrImportMetaKey,
  type ModuleRunner,
  type ModuleRunnerContext,
} from "vite/module-runner"
import { missingExportMessage, sitePath } from "./dev-errors"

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

/** errors of Node's loaders for code that only a bundler accepts */
const BUNDLER_ONLY_CODES = new Set([
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_MODULE_NOT_FOUND",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_REQUIRE_ESM",
])

/**
 * Explains an error of Node loading a dependency that dev SSR externalized, when the package has
 * code that only a bundler accepts: an ES module with extensionless imports (react-timeago), a
 * `require()` of CSS (react-spinkit). The build bundles every dependency, so it works there; in
 * develop the site adds the package to `ssr.noExternal`. Other errors are left as they are (a
 * dependency that isn't installed, an error that the package's code throws).
 */
export function explainExternalLoadError(filepath: string, error: unknown): unknown {
  if (!(error instanceof Error)) return error
  const code = (error as NodeJS.ErrnoException).code
  const bundlerOnly =
    (code !== undefined &&
      BUNDLER_ONLY_CODES.has(code) &&
      !error.message.startsWith("Cannot find package")) ||
    // (Node reads a required .css file as JavaScript)
    (error instanceof SyntaxError && /\.(css|s[ac]ss|less)\b/.test(error.stack ?? ""))
  if (!bundlerOnly) return error
  const at = filepath.lastIndexOf("/node_modules/")
  if (at === -1) return error
  const parts = filepath.slice(at + "/node_modules/".length).split("/")
  const name = parts[0]!.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]!
  error.message =
    `${error.message}\n\nNode can't load the package "${name}" as it is: develop loads dependencies with Node, ` +
    `and this one has code that only a bundler accepts. The build bundles it. To bundle it in develop too, ` +
    `add it to \`ssr.noExternal\` in gatsby-config: vite: { ssr: { noExternal: [${JSON.stringify(name)}] } }`
  return error
}

class InteropEvaluator extends ESModulesEvaluator {
  constructor(
    private root: string,
    private modules: EvaluatedModules,
  ) {
    super()
  }

  /**
   * Fails an import of a name that the module does not export, as the build and the browser do:
   * the name would be undefined (Vite checks only externals, and names no importer). Not for a
   * module that is still running, in a cycle (its exports are sealed when it ends): `export *`
   * may add the name later.
   */
  override runInlinedModule(context: ModuleRunnerContext, code: string): Promise<any> {
    const { root, modules } = this
    const request = context[ssrImportKey]
    const importer = context[ssrImportMetaKey].filename
    context[ssrImportKey] = async function checkedImport(dep, metadata) {
      const exports = await request(dep, metadata && { ...metadata, importedNames: undefined })
      const missing = Object.isSealed(exports)
        ? metadata?.importedNames?.find((name) => !(name in exports))
        : undefined
      if (!missing) return exports
      let file = modules.getModuleByUrl(dep)?.file ?? dep
      if (file.startsWith("file:")) file = fileURLToPath(file)
      const error = new SyntaxError(
        missingExportMessage(missing, sitePath(root, file), sitePath(root, importer)),
      )
      // (the stack starts at the import, where the overlay shows the code)
      Error.captureStackTrace(error, checkedImport)
      throw error
    }
    return super.runInlinedModule(context, code)
  }

  override async runExternalModule(filepath: string): Promise<any> {
    let ns: any
    try {
      ns = await super.runExternalModule(filepath)
    } catch (error) {
      throw explainExternalLoadError(filepath, error)
    }
    return externalNamespace(filepath, ns)
  }
}

/** Module runner for dev SSR: Vite's default runner, plus CommonJS default-import interop for externals. */
export function createDevSsrRunner(environment: DevEnvironment): ModuleRunner {
  const evaluatedModules = new EvaluatedModules()
  return createServerModuleRunner(environment, {
    evaluatedModules,
    evaluator: new InteropEvaluator(environment.config.root, evaluatedModules),
    // (Vite's default relies on process.setSourceMapsEnabled, which Bun has but does not apply to
    // the runner's code: this maps the stacks of errors on both)
    sourcemapInterceptor: "prepareStackTrace",
  })
}
