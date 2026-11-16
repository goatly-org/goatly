import { createServerModuleRunner, type DevEnvironment } from "vite"
import { ESModulesEvaluator, type ModuleRunner } from "vite/module-runner"

/**
 * Applies webpack-style CommonJS interop to the namespace Node returns for an external, so dev SSR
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
  const missing = Object.keys(cjs).filter((k) => k !== "default" && k !== "__esModule" && !(k in ns))
  if (!unwrapDefault && missing.length === 0) return ns
  const out: Record<PropertyKey, unknown> = Object.create(null)
  for (const key of missing) out[key] = cjs[key]
  for (const key of Object.keys(ns)) out[key] = ns[key]
  if (unwrapDefault) out.default = cjs.default
  Object.defineProperty(out, Symbol.toStringTag, { value: "Module" })
  return Object.freeze(out)
}

class InteropEvaluator extends ESModulesEvaluator {
  override async runExternalModule(filepath: string): Promise<any> {
    return interopExternalNamespace(await super.runExternalModule(filepath))
  }
}

/** Module runner for dev SSR: Vite's default runner, plus CommonJS default-import interop for externals. */
export function createDevSsrRunner(environment: DevEnvironment): ModuleRunner {
  return createServerModuleRunner(environment, { evaluator: new InteropEvaluator() })
}
