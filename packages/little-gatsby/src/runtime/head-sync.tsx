import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { escapeRawText } from "./head-markup"
import { escapeRawText as rendererEscapeRawText } from "./renderer-shared"

/** the form of script/style text the renderer's server writes (see head-markup.ts) */
const escapeText = rendererEscapeRawText ?? escapeRawText
import { HEAD_ATTRIBUTE, VALID_HEAD_TAGS } from "./react-compat"

const warned = new Set<string>()
function warnInvalid(name: string) {
  if (process.env.NODE_ENV === "production" || warned.has(name)) return
  warned.add(name)
  console.warn(
    `<${name}> is not a valid head element and is ignored in the Head export. Valid elements: ${[...VALID_HEAD_TAGS].join(", ")}`,
  )
}

/** `isEqualNode`, except: browsers hide `nonce` once connected (Gatsby 5); `<noscript>` is compared without its children (markup text on the server, elements or nothing on the client). */
function isEqualHeadNode(existing: Element, next: Element) {
  if (next.nodeName === "NOSCRIPT")
    return existing.cloneNode(false).isEqualNode(next.cloneNode(false))
  let candidate = next
  if (next.nodeName === "SCRIPT" || next.nodeName === "STYLE") {
    // the server wrote the text in escapeRawText's form (see head-markup.ts)
    const text = escapeText(next.textContent ?? "", next.nodeName === "SCRIPT" ? "script" : "style")
    if (text !== next.textContent) {
      candidate = next.cloneNode(false) as Element
      candidate.textContent = text
    }
  }
  const nonce = candidate.getAttribute("nonce")
  if (nonce && !existing.getAttribute("nonce")) {
    const clone = candidate.cloneNode(true) as HTMLElement
    clone.setAttribute("nonce", "")
    return (existing as HTMLElement).nonce === nonce && existing.isEqualNode(clone)
  }
  return existing.isEqualNode(candidate)
}

function collectHeadNodes(root: Element, out: Element[], ids: Map<string, number>) {
  for (const node of Array.from(root.children)) {
    const name = node.nodeName.toLowerCase()
    if (!VALID_HEAD_TAGS.has(name)) {
      warnInvalid(name)
      collectHeadNodes(node, out, ids)
      continue
    }
    let clone: Element
    if (name === "script") {
      // a cloned <script> keeps its "already started" flag and would never run
      clone = document.createElement("script")
      for (const attr of Array.from(node.attributes)) clone.setAttribute(attr.name, attr.value)
      clone.textContent = node.textContent
    } else clone = node.cloneNode(true) as Element
    clone.normalize() // `<title>{a} | {b}</title>`: several text nodes on the client, one in server markup
    clone.setAttribute(HEAD_ATTRIBUTE, "true")
    const id = node.getAttribute("id")
    const seen = id ? ids.get(id) : undefined
    if (seen !== undefined) out[seen] = clone // duplicate ids: the last one wins (Gatsby 5)
    else {
      if (id) ids.set(id, out.length)
      out.push(clone)
    }
  }
  return out
}

/** Makes the `[data-gatsby-head]` elements of `document.head` equal to what the Head export rendered. */
export function syncHeadElements(container: Element) {
  const next = collectHeadNodes(container, [], new Map())
  for (const existing of Array.from(document.head.querySelectorAll(`[${HEAD_ATTRIBUTE}]`))) {
    const index = next.findIndex((node) => isEqualHeadNode(existing, node))
    if (index === -1) existing.remove()
    else next.splice(index, 1) // unchanged (e.g. server-rendered): kept, scripts do not run again
  }
  document.head.append(...next)
}

function HeadSync({ container }: { container: Element }) {
  // after every render of the Head: same commit as the page – before paint, scroll handling and onRouteUpdate
  useLayoutEffect(() => syncHeadElements(container))
  // updates of the Head subtree alone (its own state, Fast Refresh)
  useLayoutEffect(() => {
    const observer = new MutationObserver(() => syncHeadElements(container))
    observer.observe(container, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    })
    return () => observer.disconnect()
  }, [container])
  return null
}

const subscribeNothing = () => () => {}
const isClient = () => true
const isServer = () => false

/**
 * Portal head mode (react-dom 18): renders the Head export into a detached element – inside the app tree, so it has every
 * context (wrapRootElement providers, location, static queries) – and syncs the result into
 * `document.head`. Renders nothing on the server and while hydrating: the server puts the Head
 * markup into `<head>` itself, so the app markup has nothing at this position. Stays mounted when a
 * page has no Head, so an empty container removes the previous page's elements.
 */
export function HeadPortal({ children }: { children?: ReactNode }) {
  const [container] = useState(() =>
    typeof document === "undefined" ? null : document.createElement("div"),
  )
  // false on the server and while hydrating, true afterwards (the renderer re-renders right after
  // hydration)
  const hydrated = useSyncExternalStore(subscribeNothing, isClient, isServer)
  if (!container || !hydrated) return null
  return createPortal(
    <>
      {children}
      <HeadSync container={container} />
    </>,
    container,
  )
}
