import { useSyncExternalStore } from "react"
import type { NodeStatus } from "../protocol"

// hash routes, so a deep link works in the dock iframe and in a tab of its own:
// #/  #/nodes?type=&q=&status=&offset=&limit=  #/node/<encoded id>

export interface NodesParams {
  type: string
  q: string
  status: NodeStatus
  offset: number
  limit: number
}

export type Route =
  | { name: "overview" }
  | ({ name: "nodes" } & NodesParams)
  | { name: "node"; id: string }
  | { name: "unknown"; hash: string }

export const DEFAULT_LIMIT = 100
const ROUTE_EVENT = "lg-datastore:route"

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#\/?/, "")
  if (raw === "") return { name: "overview" }
  if (raw.startsWith("node/")) {
    const id = decodeNodeId(raw.slice(5))
    return id === null ? { name: "unknown", hash } : { name: "node", id }
  }
  const [path, query = ""] = splitOnce(raw, "?")
  if (path !== "nodes") return { name: "unknown", hash }
  const params = new URLSearchParams(query)
  const status = params.get("status")
  return {
    name: "nodes",
    type: params.get("type") ?? "",
    q: params.get("q") ?? "",
    status: status === "pending" || status === "written" ? status : "all",
    offset: toInt(params.get("offset"), 0),
    limit: toInt(params.get("limit"), DEFAULT_LIMIT) || DEFAULT_LIMIT,
  }
}

export function nodesHref(params: Partial<NodesParams> = {}): string {
  const search = new URLSearchParams()
  if (params.type) search.set("type", params.type)
  if (params.q) search.set("q", params.q)
  if (params.status && params.status !== "all") search.set("status", params.status)
  if (params.offset) search.set("offset", String(params.offset))
  if (params.limit && params.limit !== DEFAULT_LIMIT) search.set("limit", String(params.limit))
  const query = search.toString()
  return query ? `#/nodes?${query}` : "#/nodes"
}

let lastNodes: string | null = null

/** the Nodes list as last shown (for "back" links) */
export function lastNodesHref(): string {
  return lastNodes ?? nodesHref()
}

export function rememberNodesHref(href: string) {
  lastNodes = href
}

export function nodeHref(id: string): string {
  return `#/node/${encodeNodeId(id)}`
}

// a lone surrogate (an id cut inside a surrogate pair)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/**
 * An id as a hash segment, losslessly: percent-encoded (a leading "~" as %7E), or for an id that
 * is not well-formed UTF-16 (encodeURIComponent throws on it) "~" + its JSON, percent-encoded.
 */
export function encodeNodeId(id: string): string {
  if (LONE_SURROGATE.test(id)) return `~${encodeURIComponent(JSON.stringify(id))}`
  const encoded = encodeURIComponent(id)
  return encoded.startsWith("~") ? `%7E${encoded.slice(1)}` : encoded
}

/** the id of an `encodeNodeId` segment (null: malformed) */
export function decodeNodeId(segment: string): string | null {
  if (segment.startsWith("~")) {
    try {
      const id: unknown = JSON.parse(decodeURIComponent(segment.slice(1)))
      if (typeof id === "string") return id
    } catch {}
    // not JSON: a plain "~" (typed, or a link from before the escape)
  }
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

/**
 * The Nodes list of `hash` with the search `q` (from the first row), or null when `hash` is not the
 * Nodes list: the search box reads the route when its pause ends, not the params it started with.
 */
export function searchHref(hash: string, q: string): string | null {
  const route = parseHash(hash)
  return route.name === "nodes" ? nodesHref({ ...route, q, offset: 0 }) : null
}

/** replace: no history entry (typing in the search box) */
export function navigate(href: string, replace = false) {
  if (replace) {
    history.replaceState(history.state, "", href)
    window.dispatchEvent(new Event(ROUTE_EVENT))
  } else {
    location.hash = href
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange)
  window.addEventListener(ROUTE_EVENT, onChange)
  return () => {
    window.removeEventListener("hashchange", onChange)
    window.removeEventListener(ROUTE_EVENT, onChange)
  }
}

export function useHash(): string {
  return useSyncExternalStore(subscribe, () => location.hash)
}

function splitOnce(value: string, separator: string): [string, string?] {
  const index = value.indexOf(separator)
  return index === -1 ? [value] : [value.slice(0, index), value.slice(index + 1)]
}

function toInt(value: string | null, fallback: number): number {
  const number = Number(value)
  return value !== null && Number.isSafeInteger(number) && number >= 0 ? number : fallback
}
