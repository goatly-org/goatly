import { createContext, useContext, useEffect, useState, type ScriptHTMLAttributes } from "react"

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
  /** Partytown `forward` entries (only for `off-main-thread`), e.g. `["dataLayer.push"]` */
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
/** off-main-thread scripts rendered per page (pathname → script attributes incl. `forward`) */
export const collectedScriptsByPage = new Map<string, ScriptProps[]>()

export interface PartytownContextValue {
  /** set during server rendering: collects the off-main-thread scripts of the page */
  collectScript?: (script: ScriptProps) => void
}

/** Same name and shape as `gatsby-script`'s context. */
export const PartytownContext = createContext<PartytownContextValue>({})

/** Partytown executes `<script type="text/partytown">` in a web worker. */
const PARTYTOWN_TYPE = "text/partytown"
const PARTYTOWN_PROXY = "/__third-party-proxy"

const basePath = () => (typeof __BASE_PATH__ !== "undefined" ? __BASE_PATH__ : "")

/**
 * Third-party scripts are fetched by Partytown's worker, so they go through the site's proxy
 * (configured with `partytownProxiedURLs`). Relative URLs are same-origin and stay as they are.
 */
export function proxyPartytownUrl(url: string | undefined): string | undefined {
  if (!url) return undefined
  const absolute = url.startsWith("//") ? `https:${url}` : url
  if (!/^https?:\/\//i.test(absolute)) return url
  return `${basePath()}${PARTYTOWN_PROXY}?url=${encodeURIComponent(absolute)}`
}

function inlineScriptOf(props: ScriptProps): string | undefined {
  return props.children ?? (props.dangerouslySetInnerHTML as any)?.__html
}

/** The HTML attributes of an off-main-thread script (without React/Gatsby specific props). */
function attributesOf(props: ScriptProps) {
  const {
    strategy: _strategy,
    onLoad: _onLoad,
    onError: _onError,
    children: _children,
    dangerouslySetInnerHTML: _html,
    forward: _forward,
    src: _src,
    async: _async,
    defer: _defer,
    type: _type,
    ...attributes
  } = props
  return attributes
}

/** off-main-thread scripts handed to Partytown in this session (they run once, like the others) */
const partytownScripts = new Set<string>()
const partytownKey = (props: ScriptProps) => props.id || props.src || inlineScriptOf(props)

let hydrated = false
let clientConfig: { resolveUrl?: string } = {}
let partytownUpdate: ReturnType<typeof setTimeout> | undefined
/** Partytown finished running the scripts of the initial document (its `pt0` event) */
let partytownInitialized = false
/** scripts were rendered before that: notify Partytown once it is done */
let notifyAfterInit = false

if (typeof document !== "undefined") {
  // (the client bundle is evaluated before DOMContentLoaded, Partytown starts after it)
  document.addEventListener(
    "pt0",
    () => {
      partytownInitialized = true
      if (notifyAfterInit) {
        notifyAfterInit = false
        window.dispatchEvent(new CustomEvent("ptupdate"))
      }
    },
    { once: true },
  )
}

/** @internal called by the client runtime */
export function configurePartytown(config: { resolveUrl?: string }) {
  clientConfig = config
}

/** @internal called by the client runtime after the initial render (hydration) */
export function markHydrated() {
  hydrated = true
}

/**
 * Client: after off-main-thread scripts were rendered make Partytown execute them – load
 * Partytown when the page was not server rendered with it, otherwise notify it with the
 * `ptupdate` event (it only runs scripts it has not run yet). Never while Partytown still runs the
 * scripts of the initial document: a concurrent scan would run scripts out of order. Extra
 * notifications are harmless.
 */
function schedulePartytownUpdate() {
  if (partytownUpdate !== undefined) return
  partytownUpdate = setTimeout(() => {
    partytownUpdate = undefined
    if (document.querySelector("script[data-partytown]")) {
      if (partytownInitialized) window.dispatchEvent(new CustomEvent("ptupdate"))
      else notifyAfterInit = true
      return
    }
    const w = window as any
    const lib = `${basePath()}/~partytown/`
    const forward = (collectedScriptsByPage.get(window.location.pathname) ?? []).flatMap(
      (script) => script.forward ?? [],
    )
    w.partytown = {
      ...w.partytown,
      lib,
      forward: [...new Set([...(w.partytown?.forward ?? []), ...forward])],
      ...(clientConfig.resolveUrl ? { resolveUrl: clientConfig.resolveUrl } : {}),
    }
    const script = document.createElement("script")
    script.setAttribute("data-partytown", "")
    script.src = `${lib}partytown.js`
    document.head.appendChild(script)
  }, 0)
}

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
 * `idle` scripts when the browser is idle and `off-main-thread` scripts run in a web worker
 * with [Partytown](https://partytown.qwik.dev/).
 */
export function Script(props: ScriptProps) {
  const strategy = props.strategy ?? ScriptStrategy.postHydrate
  const { collectScript } = useContext(PartytownContext)

  useEffect(() => {
    if (strategy === ScriptStrategy.offMainThread) {
      const pathname = window.location.pathname
      const scripts = collectedScriptsByPage.get(pathname) ?? []
      scripts.push({ ...attributesOf(props), src: props.src, forward: props.forward })
      collectedScriptsByPage.set(pathname, scripts)
      const key = partytownKey(props)
      if (key) partytownScripts.add(key)
      schedulePartytownUpdate()
      return () => {
        const list = collectedScriptsByPage.get(pathname)
        const index = list?.findIndex((s) => s.id === props.id && s.src === props.src) ?? -1
        if (list && index !== -1) list.splice(index, 1)
        if (list?.length === 0) collectedScriptsByPage.delete(pathname)
      }
    }
    if (strategy === ScriptStrategy.postHydrate) {
      injectScript(props)
      return
    }
    const ric = (window as any).requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 1))
    const cic = (window as any).cancelIdleCallback ?? clearTimeout
    const handle = ric(() => injectScript(props))
    return () => cic(handle)
  }, [])

  // a script Partytown already ran in this session is rendered as executed (Partytown's own
  // marker) when mounted again – e.g. navigating back to the page (never while hydrating)
  const [type] = useState(() =>
    typeof window !== "undefined" && hydrated && partytownScripts.has(partytownKey(props) ?? "")
      ? `${PARTYTOWN_TYPE}-x`
      : PARTYTOWN_TYPE,
  )

  if (strategy !== ScriptStrategy.offMainThread) return null

  const attributes = attributesOf(props)
  const inline = inlineScriptOf(props)
  if (typeof window === "undefined") {
    if (collectScript) collectScript({ ...attributes, src: props.src, forward: props.forward })
    else
      console.warn(
        `Unable to collect off-main-thread script "${props.id || props.src || "no-id-or-src"}" for configuration with Partytown.\n` +
          `Script components must be rendered by a page, wrapPageElement or wrapRootElement.`,
      )
  }
  // Partytown marks scripts it ran (attributes), hence suppressHydrationWarning
  if (inline !== undefined)
    return (
      <script
        {...attributes}
        type={type}
        data-strategy={strategy}
        dangerouslySetInnerHTML={{ __html: inline }}
        suppressHydrationWarning
      />
    )
  return (
    <script
      {...attributes}
      type={type}
      data-strategy={strategy}
      src={proxyPartytownUrl(props.src)}
      suppressHydrationWarning
    />
  )
}
