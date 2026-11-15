import { useEffect, type ScriptHTMLAttributes } from "react"

export enum ScriptStrategy {
  postHydrate = "post-hydrate",
  idle = "idle",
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
export const collectedScriptsByPage = new Map<string, unknown[]>()

function injectScript(props: ScriptProps) {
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
  const key = id || src || inline
  if (!key) return undefined
  if (scriptCache.has(key)) {
    const cached = scriptCallbackCache.get(key)
    if (cached?.load?.event && onLoad) onLoad(cached.load.event)
    else if (onLoad) cached?.load?.callbacks.push(onLoad)
    if (cached?.error?.event && onError) onError(cached.error.event)
    else if (onError) cached?.error?.callbacks.push(onError)
    return undefined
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
  const entry = {
    load: {
      callbacks: onLoad ? [onLoad] : ([] as Array<(e: Event) => void>),
      event: undefined as Event | undefined,
    },
    error: {
      callbacks: onError ? [onError] : ([] as Array<(e: Event) => void>),
      event: undefined as Event | undefined,
    },
  }
  scriptCallbackCache.set(key, entry)
  if (src) {
    script.src = src
    script.addEventListener("load", (e) => {
      entry.load.event = e
      entry.load.callbacks.forEach((cb) => cb(e))
    })
    script.addEventListener("error", (e) => {
      entry.error.event = e
      entry.error.callbacks.forEach((cb) => cb(e))
    })
  } else if (inline) script.textContent = inline
  scriptCache.add(key)
  document.body.appendChild(script)
  return script
}

/**
 * Gatsby's `<Script>` component. `post-hydrate` scripts are injected after hydration,
 * `idle` scripts when the browser is idle. `off-main-thread` (Partytown) falls back to `idle`.
 */
export function Script(props: ScriptProps) {
  const strategy = props.strategy ?? ScriptStrategy.postHydrate
  useEffect(() => {
    if (strategy === ScriptStrategy.postHydrate) {
      injectScript(props)
      return
    }
    const ric = (window as any).requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 1))
    const cic = (window as any).cancelIdleCallback ?? clearTimeout
    const handle = ric(() => injectScript(props))
    return () => cic(handle)
  }, [])
  return null
}
