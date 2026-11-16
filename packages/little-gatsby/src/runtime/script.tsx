import { useEffect, type ScriptHTMLAttributes } from "react"

export enum ScriptStrategy {
  postHydrate = "post-hydrate",
  idle = "idle",
  /** Partytown in Gatsby – not supported: the script runs on the main thread like `idle` */
  offMainThread = "off-main-thread",
}

export interface ScriptProps extends Omit<
  ScriptHTMLAttributes<HTMLScriptElement>,
  "onLoad" | "onError"
> {
  id?: string
  strategy?: ScriptStrategy | `${ScriptStrategy}`
  children?: string
  onLoad?: (event: Event) => void
  onError?: (event: ErrorEvent | Event) => void
  /** Partytown `forward` entries in Gatsby (ignored: off-main-thread scripts run on the main thread) */
  forward?: string[]
}

export const scriptCache = new Set<string>()
export const scriptCallbackCache = new Map<
  string,
  {
    load?: { callbacks: Array<(e: Event) => void>; event?: Event }
    error?: { callbacks: Array<(e: Event) => void>; event?: Event }
  }
>()
/** Gatsby collects off-main-thread scripts here for Partytown (always empty in little-gatsby) */
export const collectedScriptsByPage = new Map<string, ScriptProps[]>()

type Callback = (e: Event) => void

/** what one mounted `<Script>` injected or registered (for its cleanup) */
interface Injected {
  /** the element this mount created */
  script?: HTMLScriptElement
  key?: string
  onLoad?: Callback
  onError?: Callback
}

/**
 * Injects a script like gatsby-script: scripts with an `id` or `src` run once per session (later
 * mounts get the cached load/error event), inline scripts without an `id` run on every mount.
 */
function injectScript(props: ScriptProps, strategy: string): Injected {
  const {
    id,
    src,
    strategy: _s,
    onLoad,
    onError,
    children,
    dangerouslySetInnerHTML,
    forward: _f,
    ...attributes
  } = props
  const inline = children ?? (dangerouslySetInnerHTML as any)?.__html
  const key = id || src
  if (!key && !inline) return {}
  if (key && scriptCache.has(key)) {
    const cached = scriptCallbackCache.get(key)
    if (cached?.load?.event && onLoad) onLoad(cached.load.event)
    else if (onLoad) cached?.load?.callbacks.push(onLoad)
    if (cached?.error?.event && onError) onError(cached.error.event)
    else if (onError) cached?.error?.callbacks.push(onError)
    return { key, onLoad, onError }
  }
  const script = document.createElement("script")
  if (id) script.id = id
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue
    script.setAttribute(
      name === "className" ? "class" : name === "crossOrigin" ? "crossorigin" : name,
      value === true ? "" : String(value),
    )
  }
  script.dataset.strategy = strategy
  const entry = {
    load: {
      callbacks: onLoad ? [onLoad] : ([] as Callback[]),
      event: undefined as Event | undefined,
    },
    error: {
      callbacks: onError ? [onError] : ([] as Callback[]),
      event: undefined as Event | undefined,
    },
  }
  if (key) scriptCallbackCache.set(key, entry)
  script.addEventListener("load", (e) => {
    entry.load.event = e
    for (const cb of entry.load.callbacks.slice()) cb(e)
  })
  script.addEventListener("error", (e) => {
    entry.error.event = e
    for (const cb of entry.error.callbacks.slice()) cb(e)
  })
  if (src) script.src = src
  else if (inline) script.textContent = inline
  if (key) scriptCache.add(key)
  document.body.appendChild(script)
  return { script, key, onLoad, onError }
}

/** unmount: the element goes away and this mount's callbacks are not called any more (Gatsby) */
function removeInjected(injected: Injected | undefined) {
  if (!injected) return
  const entry = injected.key ? scriptCallbackCache.get(injected.key) : undefined
  const drop = (list: Callback[] | undefined, cb: Callback | undefined) => {
    const index = list && cb ? list.indexOf(cb) : -1
    if (index !== -1) list!.splice(index, 1)
  }
  drop(entry?.load?.callbacks, injected.onLoad)
  drop(entry?.error?.callbacks, injected.onError)
  injected.script?.remove()
}

/**
 * Gatsby's `<Script>` component. `post-hydrate` scripts are injected after hydration,
 * `idle` scripts when the browser is idle. `off-main-thread` (Partytown in Gatsby) is not
 * supported: those scripts run on the main thread when the browser is idle.
 */
export function Script(props: ScriptProps) {
  const strategy = props.strategy ?? ScriptStrategy.postHydrate
  useEffect(() => {
    let injected: Injected | undefined
    if (strategy === ScriptStrategy.postHydrate) injected = injectScript(props, strategy)
    else {
      if (strategy === ScriptStrategy.offMainThread) warnOffMainThread(props)
      const ric = (window as any).requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 1))
      // (like Gatsby, an idle script still runs when its component unmounted before)
      ric(() => {
        injected = injectScript(props, strategy)
      })
    }
    return () => removeInjected(injected)
  }, [])
  return null
}

let warnedOffMainThread = false
function warnOffMainThread(props: ScriptProps) {
  if (warnedOffMainThread || process.env.NODE_ENV === "production") return
  warnedOffMainThread = true
  console.warn(
    `<Script strategy="off-main-thread"> (Partytown) is not supported by little-gatsby: "${props.id || props.src || "inline script"}" runs on the main thread when the browser is idle.`,
  )
}
