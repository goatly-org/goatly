import { createContext } from "react"

export interface RuntimePlugin {
  name: string
  plugin: Record<string, any>
  options: Record<string, unknown>
}

/** Merges CommonJS default exports into the namespace so `exports.foo` APIs are found. */
export function normalizePluginModule(mod: Record<string, any>): Record<string, any> {
  if (!mod) return {}
  const out: Record<string, any> = { ...mod }
  const def = mod.default
  if (def && typeof def === "object") {
    for (const key of Object.keys(def))
      if (!(key in out) || out[key] === undefined) out[key] = def[key]
  }
  return out
}

export function createApiRunner(
  plugins: RuntimePlugin[],
  extraArgs: () => Record<string, unknown> = () => ({}),
) {
  const normalized = plugins.map((p) => ({ ...p, plugin: normalizePluginModule(p.plugin) }))
  /** Gatsby's `apiRunner(api, args, defaultReturn, argTransform)` */
  function apiRunner(
    api: string,
    args: Record<string, any> = {},
    defaultReturn?: unknown,
    argTransform?: (x: { args: any; result: any; plugin: RuntimePlugin }) => any,
  ): any[] {
    let currentArgs = args
    const results: unknown[] = []
    for (const plugin of normalized) {
      const fn = plugin.plugin[api]
      if (typeof fn !== "function") continue
      const result = fn({ ...extraArgs(), ...currentArgs }, plugin.options)
      if (result !== undefined) {
        results.push(result)
        if (argTransform) currentArgs = argTransform({ args: currentArgs, result, plugin })
      }
    }
    if (results.length > 0) return results
    if (defaultReturn !== undefined) return [defaultReturn]
    return []
  }
  async function apiRunnerAsync(
    api: string,
    args: Record<string, any> = {},
    defaultReturn?: unknown,
  ) {
    const results: unknown[] = []
    for (const plugin of normalized) {
      const fn = plugin.plugin[api]
      if (typeof fn !== "function") continue
      results.push(await fn({ ...extraArgs(), ...args }, plugin.options))
    }
    return results.length ? results : defaultReturn !== undefined ? [defaultReturn] : []
  }
  function hasApi(api: string) {
    return normalized.some((p) => typeof p.plugin[api] === "function")
  }
  return { apiRunner, apiRunnerAsync, hasApi, plugins: normalized }
}

/** Wraps an element through `wrapRootElement` / `wrapPageElement` style APIs. */
export function wrapElement(
  runner: ReturnType<typeof createApiRunner>,
  api: "wrapRootElement" | "wrapPageElement",
  element: any,
  extra: Record<string, unknown>,
) {
  return runner
    .apiRunner(api, { element, ...extra }, element, ({ result }) => ({ element: result, ...extra }))
    .pop()
}

export type ApiRunner = ReturnType<typeof createApiRunner>

/**
 * The browser/SSR plugin API runner of the current root (provided by `AppRoot`/`HeadRoot`, read by
 * the page body and the public `PageRenderer`). Lives here, next to the runner, so feature modules
 * never import `./app`.
 */
export const ApiRunnerContext = createContext<ApiRunner | null>(null)
ApiRunnerContext.displayName = "ApiRunnerContext"
