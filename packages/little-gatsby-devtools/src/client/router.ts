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

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#\/?/, "")
  if (raw === "") return { name: "overview" }
  if (raw.startsWith("node/")) {
    try {
      return { name: "node", id: decodeURIComponent(raw.slice(5)) }
    } catch {
      return { name: "unknown", hash }
    }
  }
  const [path, ...query] = raw.split("?")
  if (path !== "nodes") return { name: "unknown", hash }
  const params = new URLSearchParams(query.join("?"))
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

// (a lone surrogate, from an id cut inside a surrogate pair, becomes U+FFFD)
export function nodeHref(id: string): string {
  return `#/node/${encodeURIComponent(id.toWellFormed())}`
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
  if (replace) location.replace(href)
  else location.hash = href
}

function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange)
  return () => window.removeEventListener("hashchange", onChange)
}

export function useHash(): string {
  return useSyncExternalStore(subscribe, () => location.hash)
}

function toInt(value: string | null, fallback: number): number {
  const number = Number(value)
  return value !== null && Number.isSafeInteger(number) && number >= 0 ? number : fallback
}
