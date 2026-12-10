/**
 * Fast Refresh for Preact in `gatsby develop`: the API of @vitejs/plugin-react's runtime
 * (`/@react-refresh`), implemented with Prefresh.
 *
 * goatly compiles components with @vitejs/plugin-react's Fast Refresh transform (oxc), which
 * registers components (`$RefreshReg$`, `$RefreshSig$`) and, when a module is updated, asks this
 * runtime whether the update can be applied in place (`validateRefreshBoundaryAndEnqueueUpdate`).
 * React's runtime applies it through react-dom; this one hands the components to Prefresh
 * (@prefresh/core), which swaps them in the mounted Preact tree and keeps their state when their
 * hook signature did not change. The transform is the same one @prefresh/vite uses with Vite 8.
 */
import "@prefresh/core"
import { flush } from "@prefresh/utils"

declare const window: Window & {
  __PREFRESH__: {
    register(type: unknown, id: string): void
    sign(
      type: unknown,
      key: string | undefined,
      forceReset: boolean | undefined,
      getCustomHooks: (() => unknown[]) | undefined,
      status: "begin" | "needsHooks",
    ): void
  }
  __registerBeforePerformReactRefresh?: (cb: () => unknown) => void
  __getReactRefreshIgnoredExports?: (context: { id: string }) => string[]
}

type Exports = Record<string, unknown>

/** The preamble calls it with `window`: @prefresh/core hooked into Preact when it was imported. */
export function injectIntoGlobalHook(_globalObject: unknown): void {}

/** `$RefreshReg$`: a component and an id that is the same in every version of its module. */
export function register(type: unknown, id: string): void {
  window.__PREFRESH__.register(type, id)
}

/**
 * `$RefreshSig$`: the hook signature of a component. Called with the component, the signature key
 * and the custom hooks when the module runs, and without arguments when the component first renders
 * (the time to collect the signatures of its custom hooks).
 */
export function createSignatureFunctionForTransform() {
  let savedType: unknown
  let hasCustomHooks = false
  let didCollectHooks = false
  return (
    type?: unknown,
    key?: string,
    forceReset?: boolean,
    getCustomHooks?: () => unknown[],
  ): unknown => {
    if (typeof key === "string") {
      // the innermost call of a HOC chain (_s(hoc(_s(Component)))) is the component itself
      if (!savedType) {
        savedType = type
        hasCustomHooks = typeof getCustomHooks === "function"
      }
      if (type != null) window.__PREFRESH__.sign(type, key, forceReset, getCustomHooks, "begin")
      return type
    }
    if (!didCollectHooks && hasCustomHooks) {
      didCollectHooks = true
      window.__PREFRESH__.sign(savedType, undefined, undefined, undefined, "needsHooks")
    }
    return undefined
  }
}

/**
 * A component, by the same rules as React's runtime: a class component (preact/compat marks them
 * `isReactComponent`, also `memo` and `forwardRef`, which are functions in Preact), or a function
 * whose name starts with a capital letter.
 */
function isLikelyComponentType(type: unknown): boolean {
  if (typeof type !== "function") return false
  const prototype = (type as { prototype?: any }).prototype
  if (prototype != null) {
    if (prototype.isReactComponent) return true
    const ownNames = Object.getOwnPropertyNames(prototype)
    // a class that is not a component
    if (ownNames.length > 1 || ownNames[0] !== "constructor") return false
    if (Object.getPrototypeOf(prototype) !== Object.prototype) return false
  }
  const name = (type as { name?: unknown; displayName?: unknown }).name || (type as any).displayName
  return typeof name === "string" && /^[A-Z]/.test(name)
}

function isPlainObject(value: unknown): value is Exports {
  return (
    Object.prototype.toString.call(value) === "[object Object]" &&
    ((value as object).constructor === Object || (value as object).constructor === undefined)
  )
}

/** An object of components (`export const Tabs = { List, Panel }`). */
function isCompoundComponent(value: unknown): value is Exports {
  if (!isPlainObject(value)) return false
  for (const key in value) if (!isLikelyComponentType(value[key])) return false
  return true
}

/** Registers the components a module exports (e.g. those the transform does not see, like HOCs). */
export function registerExportsForReactRefresh(filename: string, moduleExports: Exports): void {
  for (const key in moduleExports) {
    if (key === "__esModule") continue
    const value = moduleExports[key]
    if (isLikelyComponentType(value)) register(value, `${filename} export ${key}`)
    else if (isCompoundComponent(value))
      for (const subKey in value) register(value[subKey], `${filename} export ${key}-${subKey}`)
  }
}

const beforeRefresh: Array<() => unknown> = []
window.__registerBeforePerformReactRefresh = (cb) => {
  beforeRefresh.push(cb)
}

let timer: ReturnType<typeof setTimeout> | undefined
/** Applies the updates of the modules that changed together, once they all ran. */
function enqueueUpdate() {
  clearTimeout(timer)
  timer = setTimeout(async () => {
    if (beforeRefresh.length) await Promise.all(beforeRefresh.map((cb) => cb()))
    try {
      flush()
    } catch (error) {
      console.error("[goatly] Fast Refresh with Prefresh failed, reloading the page:", error)
      location.reload()
    }
  }, 16)
}

/**
 * Whether the new version of a module can be applied in place: it exports the same names as the
 * old one, and everything but its components is unchanged (anything else could be in use by
 * modules that are not updated). Returns why not, or nothing when the update was queued.
 */
export function validateRefreshBoundaryAndEnqueueUpdate(
  id: string,
  prevExports: Exports,
  nextExports: Exports,
): string | undefined {
  let hasExports = false
  const ignoredExports = window.__getReactRefreshIgnoredExports?.({ id }) ?? []
  for (const key in prevExports) {
    if (ignoredExports.includes(key)) continue
    if (!(key in nextExports)) return `Could not Fast Refresh (export "${key}" removed)`
  }
  for (const key in nextExports) {
    if (ignoredExports.includes(key)) continue
    hasExports = true
    if (!(key in prevExports)) return `Could not Fast Refresh (export "${key}" added)`
    const next = nextExports[key]
    const prev = prevExports[key]
    if (isLikelyComponentType(next)) continue
    if (isCompoundComponent(next)) {
      if (!isCompoundComponent(prev))
        return `Could not Fast Refresh (compound component "${key}" added)`
      for (const subKey in prev)
        if (!(subKey in next))
          return `Could not Fast Refresh (compound component "${key}.${subKey}" removed)`
      for (const subKey in next)
        if (!(subKey in prev))
          return `Could not Fast Refresh (compound component "${key}.${subKey}" added)`
      continue
    }
    if (prev !== next) return `Could not Fast Refresh ("${key}" export is incompatible)`
  }
  if (!hasExports) return "No exports"
  enqueueUpdate()
  return undefined
}

/** (hides a vite-ignored dynamic import from Vite's analysis of the modules that use it) */
export const __hmr_import = (module: string) => import(/* @vite-ignore */ module)

export default { injectIntoGlobalHook }
