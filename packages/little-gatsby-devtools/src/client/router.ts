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
    try {
      return { name: "node", id: decodeURIComponent(raw.slice(5)) }
    } catch {
      return { name: "unknown", hash }
    }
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
  return `#/node/${encodeURIComponent(id)}`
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
