import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { Node, Page } from "../types"
import type { DataStore } from "../datastore"
import { ALL_TYPES, type QueryDependencies } from "../query/dependencies"
import { generatePageDataPath } from "../utils/paths"
import { pageDataPrefix } from "./page-data"

/**
 * Incremental query running (like Gatsby's page dependency tracking): every page query records
 * the nodes and node types it read. The next build only re-runs queries whose query/context
 * changed or whose dependencies changed – the results of all other pages are taken from their
 * existing `page-data.json` (needed only when their HTML has to be rendered again).
 */

export const QUERY_STATE_VERSION = 1
/** above this many node dependencies a page depends on the nodes' types instead (bounded state) */
const MAX_NODE_DEPENDENCIES = 200

// the one-shot hash (Node >= 21.7, Bun) costs half of a Hash object
const sha1Hex: (s: string) => string =
  typeof crypto.hash === "function"
    ? (s) => crypto.hash("sha1", s)
    : (s) => crypto.createHash("sha1").update(s).digest("hex")
const hexCodes: number[] = Array.from({ length: 16 }, () => 0)

/** first 16 hex chars of the SHA-1 */
export function hashString(s: string): string {
  const hex = sha1Hex(s)
  // copied: a slice would keep the whole 40-char digest alive, and hundreds of thousands of
  // digests are kept until the build ends (Buffer#toString("hex") is slower on Node)
  for (let i = 0; i < 16; i++) hexCodes[i] = hex.charCodeAt(i)
  return String.fromCharCode(...hexCodes)
}

/** [digest, type] per node id (without prototype: ids like "__proto__" are plain keys) */
export type NodeStates = Record<string, [string, string]>

/** nodes and node types whose state differs from the previous build's */
export interface NodeChanges {
  nodes: Set<string>
  types: Set<string>
}

export interface PageQueryState {
  /** query, variables and component */
  q: string
  /** hash of the result JSON */
  r: string
  /** node ids the query read */
  n: string[]
  /** node types queried as a whole */
  c: string[]
}

export interface QueryState {
  version: number
  /** marker of the persisted nodes this state belongs to (see `restoredGeneration`) */
  generation?: string
  schemaHash: string
  nodes: NodeStates
  /** number of `nodes` (counting the keys of large sites takes a while) */
  nodeCount?: number
  pages: Record<string, PageQueryState>
}

export function readQueryState(file: string): QueryState | null {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8")) as QueryState
    if (state?.version !== QUERY_STATE_VERSION) return null
    // (a node with the id "constructor" must not be found in Object.prototype)
    Object.setPrototypeOf(state.nodes, null)
    return state
  } catch {
    return null
  }
}

export async function writeQueryState(file: string, state: QueryState) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await fs.promises.writeFile(file, JSON.stringify(state))
}

export function createQueryState(
  schemaHash: string,
  nodes: NodeStates,
  nodeCount?: number,
): QueryState {
  return { version: QUERY_STATE_VERSION, schemaHash, nodes, nodeCount, pages: {} }
}

/**
 * What a query can observe of a node: its content (contentDigest), fields added with
 * `createNodeField` and the parent/children relations (which do not change the digest).
 */
export function nodeDigest(node: Node): string {
  return hashString(
    `${node.internal.contentDigest}|${node.parent ?? ""}|${(node.children ?? []).join(",")}|${
      node.fields === undefined ? "" : JSON.stringify(node.fields)
    }`,
  )
}

/**
 * Applies the node changes of this run to the previous node digests (deleted nodes removed) – in
 * place: for large sites copying the previous state cost more than the rest of this step. Returns
 * the number of nodes afterwards (`count`: before). With `changed`, collects the nodes and types
 * whose state differs from the previous one, exactly what comparing all nodes would find.
 */
export function applyNodeChanges(
  states: NodeStates,
  count: number,
  changes: ReadonlyMap<string, [string, string] | null>,
  changed?: NodeChanges,
): number {
  for (const [id, state] of changes) {
    const before = states[id]
    if (state) {
      if (!before) count++
      else if (before[0] === state[0] && before[1] === state[1]) continue
      else changed?.types.add(before[1])
      changed?.nodes.add(id)
      changed?.types.add(state[1])
      states[id] = state
    } else if (before) {
      count--
      changed?.nodes.add(id)
      changed?.types.add(before[1])
      delete states[id]
    }
  }
  return count
}

export function computeNodeStates(nodes: Iterable<Node>): NodeStates {
  const states: NodeStates = Object.create(null)
  for (const node of nodes) states[node.id] = [nodeDigest(node), node.internal.type]
  return states
}

/** adds the nodes (and their types before and after) whose state differs to `changed` */
export function diffNodeStates(nodes: NodeStates, previous: NodeStates, changed: NodeChanges) {
  for (const id in nodes) {
    const [digest, type] = nodes[id]!
    const before = previous[id]
    if (before && before[0] === digest && before[1] === type) continue
    changed.nodes.add(id)
    changed.types.add(type)
    if (before) changed.types.add(before[1])
  }
  for (const id in previous) {
    if (nodes[id]) continue
    changed.nodes.add(id)
    changed.types.add(previous[id]![1])
  }
}

/**
 * The node digests of this build: the previous build's with the changes of this run applied (no
 * pass over all nodes – for lazy datastores that would mean deserializing all of them). All nodes
 * are read when there is nothing to start from or the result does not match the store's count.
 */
export function currentNodeStates(options: {
  /** the previous state when it describes the restored nodes (its digests are updated in place) */
  base: QueryState | null
  /** nodes were restored from the cache */
  restored: boolean
  changes: ReadonlyMap<string, [string, string] | null>
  store: Pick<DataStore, "countNodes" | "iterateNodes">
}): { states: NodeStates; count: number; changed?: NodeChanges } {
  const { base, restored, changes, store } = options
  let changed: NodeChanges | undefined
  if (base) {
    changed = { nodes: new Set(), types: new Set() }
    const before = base.nodeCount ?? Object.keys(base.nodes).length
    const count = applyNodeChanges(base.nodes, before, changes, changed)
    if (count === store.countNodes()) return { states: base.nodes, count, changed }
  } else if (!restored) {
    // nothing restored: every node was created by this run and its change recorded
    const states: NodeStates = Object.create(null)
    const count = applyNodeChanges(states, 0, changes)
    if (count === store.countNodes()) return { states, count }
  }
  const states = computeNodeStates(store.iterateNodes())
  // (compared with the digests the changes were applied to: with the changes found when applying
  // them, that finds at least everything comparing with the previous digests would)
  if (base) diffNodeStates(states, base.nodes, changed!)
  return { states, count: Object.keys(states).length, changed }
}

/** JSON with the contents of Set/Map (GraphQL turns a Set variable into a list) */
function contextJson(context: unknown): string {
  return JSON.stringify(context ?? {}, (_key, value) => {
    if (value instanceof Set) return { __set: [...value] }
    if (value instanceof Map) return { __map: [...value.entries()] }
    if (typeof value === "bigint") return `${value}n`
    return value
  })
}

/** Hash of everything besides data that determines a page's query result. */
export function pageQueryHash(page: Page, query: string | undefined): string {
  return hashString(
    `${query ?? ""}\0${page.path}\0${page.matchPath ?? ""}\0${page.componentPath}\0${contextJson(
      page.context,
    )}`,
  )
}

/** Page dependencies as stored in the query state (many node ids collapse to their types). */
export function serializeDependencies(
  deps: QueryDependencies,
  typeOf: (id: string) => string | undefined,
): { n: string[]; c: string[] } {
  if (deps.nodes.size <= MAX_NODE_DEPENDENCIES)
    return { n: [...deps.nodes].sort(), c: [...deps.connections].sort() }
  const connections = new Set(deps.connections)
  // ids of nodes that do not exist (yet) stay node dependencies: they could be created with any type
  const missing: string[] = []
  for (const id of deps.nodes) {
    const type = typeOf(id)
    if (type) connections.add(type)
    else missing.push(id)
  }
  return { n: missing.sort(), c: [...connections].sort() }
}

export interface Classification {
  /** pages whose query has to run */
  dirty: Page[]
  /** pages whose previous result is still valid */
  clean: Page[]
  /** query hash per page path */
  queryHashes: Map<string, string>
  /** why queries have to run (for the build output) */
  reason?: string
}

/** Decides which page queries have to run again. */
export function classifyPages(options: {
  pages: Page[]
  componentQueries: Record<string, string>
  previous: QueryState | null
  nodes: NodeStates
  /** the node changes since `previous` when known (otherwise `nodes` are compared with its nodes) */
  changed?: NodeChanges
  schemaHash: string
}): Classification {
  const { pages, componentQueries, previous, nodes, schemaHash } = options
  const queryHashes = new Map<string, string>()
  for (const page of pages)
    queryHashes.set(page.path, pageQueryHash(page, componentQueries[page.componentPath]))
  if (!previous) return { dirty: pages, clean: [], queryHashes, reason: "no cached query results" }
  if (previous.schemaHash !== schemaHash)
    return { dirty: pages, clean: [], queryHashes, reason: "the GraphQL schema changed" }

  let changed = options.changed
  if (!changed) {
    changed = { nodes: new Set(), types: new Set() }
    diffNodeStates(nodes, previous.nodes, changed)
  }
  const { nodes: changedNodes, types: changedTypes } = changed

  // (like Gatsby, the query state is trusted as the record of the page-data written: whether the
  // files still exist in public/ is not checked, which would cost a stat per page)
  const dirty: Page[] = []
  const clean: Page[] = []
  for (const page of pages) {
    const before = previous.pages[page.path]
    const isDirty =
      !before ||
      before.q !== queryHashes.get(page.path) ||
      before.n.some((id) => changedNodes.has(id)) ||
      before.c.some((type) => (type === ALL_TYPES ? changedNodes.size > 0 : changedTypes.has(type)))
    ;(isDirty ? dirty : clean).push(page)
  }
  return { dirty, clean, queryHashes }
}

/**
 * Whether the HTML of a page lies in public/assets/, which every build deletes before bundling:
 * the HTML state cannot vouch for it (it is rendered on every build).
 */
export function htmlRemovedEachBuild(pagePath: string): boolean {
  return pagePath === "/assets" || pagePath.startsWith("/assets/")
}

/** Digest of everything the HTML/page-data of a page depends on (besides the renderer). */
export function htmlDigest(page: Page, resultHash: string) {
  return hashString(`${page.componentChunkName}|${page.matchPath ?? ""}|${resultHash}`)
}

/** what render workers write after the result */
const PAGE_DATA_END =
  /^,"staticQueryHashes":(\[(?:"[^"\\]*"(?:,"[^"\\]*")*)?\]),"slicesMap":\{\}\}$/

/**
 * The query result (`{ data, pageContext }` JSON) of a page from its existing page-data.json, with
 * the file's static query hashes (JSON) when it is exactly what a render worker writes for the
 * page with this result: then it needs to be written again only if they changed.
 */
export function readCachedResult(
  publicDir: string,
  page: Page,
): { resultJson: string; staticQueryHashes?: string } | undefined {
  let text: string
  try {
    text = fs.readFileSync(generatePageDataPath(publicDir, page.path), "utf8")
  } catch {
    return undefined
  }
  // written for this page by a render worker: the result is the text between the prefix and the
  // static query hashes (parsing and serializing it again costs several times the read)
  const prefix = pageDataPrefix(page.componentChunkName, page.path, page.matchPath)
  const end = text.lastIndexOf(',"staticQueryHashes":')
  const tail =
    end > prefix.length && text.startsWith(prefix) ? PAGE_DATA_END.exec(text.slice(end)) : null
  if (tail) return { resultJson: text.slice(prefix.length, end), staticQueryHashes: tail[1] }
  // (written by an older version, rewritten by a plugin, or the page's fields changed)
  try {
    const pageData = JSON.parse(text)
    return pageData?.result === undefined
      ? undefined
      : { resultJson: JSON.stringify(pageData.result) }
  } catch {
    return undefined
  }
}
