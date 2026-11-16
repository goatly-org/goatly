import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ScriptHTMLAttributes,
} from "react"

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

/**
 * The last rendered element of each off-main-thread script (by id/src/content): a script runs once
 * per session (like the other strategies) – when it is rendered again, the previous element tells
 * whether Partytown took it.
 */
const partytownElements = new Map<string, Pick<Element, "hasAttribute" | "getAttribute">>()

/** @internal remembers the rendered element of an off-main-thread script */
export function rememberPartytownElement(
  key: string | undefined,
  element: Pick<Element, "hasAttribute" | "getAttribute"> | null,
) {
  if (key && element) partytownElements.set(key, element)
}

/**
 * @internal `type` of an off-main-thread script rendered (again) after hydration: executed
 * (Partytown's own marker, so it does not run twice) when Partytown took its previous element.
 */
export function partytownScriptType(key: string | undefined): string {
  const previous = key ? partytownElements.get(key) : undefined
  if (!previous) return PARTYTOWN_TYPE
  return previous.hasAttribute("data-ptid") || previous.getAttribute("type") !== PARTYTOWN_TYPE
    ? `${PARTYTOWN_TYPE}-x`
    : PARTYTOWN_TYPE
}
const partytownKey = (props: ScriptProps) => props.id || props.src || inlineScriptOf(props)

let hydrated = false
let clientConfig: { resolveUrl?: string } = {}
let partytownUpdate: ReturnType<typeof setTimeout> | undefined

/** @internal called by the client runtime */
export function configurePartytown(config: { resolveUrl?: string }) {
  clientConfig = config
}

/** @internal called by the client runtime after the initial render (hydration) */
export function markHydrated() {
  hydrated = true
}

/**
 * Client: after off-main-thread scripts were rendered make sure Partytown runs them. Once loaded,
 * Partytown finds scripts itself (its initial scan and a MutationObserver for `text/partytown`
 * elements) – it is never notified with `ptupdate`, a second scan would run scripts out of order.
 * When the page was not server rendered with Partytown, it is loaded here.
 */
function schedulePartytownUpdate() {
  if (partytownUpdate !== undefined) return
  partytownUpdate = setTimeout(() => {
    partytownUpdate = undefined
    if (document.querySelector("script[data-partytown]")) return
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
  const element = useRef<HTMLScriptElement>(null)

  useEffect(() => {
    if (strategy === ScriptStrategy.offMainThread) {
      const pathname = window.location.pathname
      const scripts = collectedScriptsByPage.get(pathname) ?? []
      scripts.push({ ...attributesOf(props), src: props.src, forward: props.forward })
      collectedScriptsByPage.set(pathname, scripts)
      const key = partytownKey(props)
      rememberPartytownElement(key, element.current)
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

  // A script Partytown already took in this session is rendered as executed (Partytown's own
  // marker) when it is rendered again, e.g. on the next page. Decided from the previous element
  // (still around while the new page renders – its cleanup runs later): if Partytown has not taken
  // it yet (navigated away right away), this one runs instead. Never while hydrating.
  const [type] = useState(() =>
    typeof window === "undefined" || !hydrated
      ? PARTYTOWN_TYPE
      : partytownScriptType(partytownKey(props)),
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
        ref={element}
        suppressHydrationWarning
      />
    )
  return (
    <script
      {...attributes}
      type={type}
      data-strategy={strategy}
      src={proxyPartytownUrl(props.src)}
      ref={element}
      suppressHydrationWarning
    />
  )
}
