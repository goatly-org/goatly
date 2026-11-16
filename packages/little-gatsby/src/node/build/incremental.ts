import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { Node, Page } from "../types"
import { ALL_TYPES, type QueryDependencies } from "../query/dependencies"
import { generatePageDataPath } from "../utils/paths"

/**
 * Incremental query running (like Gatsby's page dependency tracking): every page query records
 * the nodes and node types it read. The next build only re-runs queries whose query/context
 * changed or whose dependencies changed – the results of all other pages are taken from their
 * existing `page-data.json` (needed only when their HTML has to be rendered again).
 */

const QUERY_STATE_VERSION = 1
/** above this many node dependencies a page depends on the nodes' types instead (bounded state) */
const MAX_NODE_DEPENDENCIES = 200

export function hashString(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 16)
}

/** [digest, type] per node id */
export type NodeStates = Record<string, [string, string]>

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
  pages: Record<string, PageQueryState>
}

export function readQueryState(file: string): QueryState | null {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8")) as QueryState
    return state?.version === QUERY_STATE_VERSION ? state : null
  } catch {
    return null
  }
}

export async function writeQueryState(file: string, state: QueryState) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await fs.promises.writeFile(file, JSON.stringify(state))
}

export function createQueryState(schemaHash: string, nodes: NodeStates): QueryState {
  return { version: QUERY_STATE_VERSION, schemaHash, nodes, pages: {} }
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

/** previous node digests with the changes of this run applied (deleted nodes removed) */
export function applyNodeChanges(
  previous: NodeStates,
  changes: ReadonlyMap<string, [string, string] | null>,
): NodeStates {
  const states: NodeStates = Object.assign(Object.create(null), previous)
  for (const [id, state] of changes) {
    if (state) states[id] = state
    else delete states[id]
  }
  return states
}

export function computeNodeStates(nodes: Iterable<Node>): NodeStates {
  const states: NodeStates = Object.create(null)
  for (const node of nodes) states[node.id] = [nodeDigest(node), node.internal.type]
  return states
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
  schemaHash: string
  publicDir: string
}): Classification {
  const { pages, componentQueries, previous, nodes, schemaHash, publicDir } = options
  const queryHashes = new Map<string, string>()
  for (const page of pages)
    queryHashes.set(page.path, pageQueryHash(page, componentQueries[page.componentPath]))
  if (!previous) return { dirty: pages, clean: [], queryHashes, reason: "no cached query results" }
  if (previous.schemaHash !== schemaHash)
    return { dirty: pages, clean: [], queryHashes, reason: "the GraphQL schema changed" }

  const changedNodes = new Set<string>()
  const changedTypes = new Set<string>()
  for (const id in nodes) {
    const [digest, type] = nodes[id]!
    const before = previous.nodes[id]
    if (before && before[0] === digest && before[1] === type) continue
    changedNodes.add(id)
    changedTypes.add(type)
    if (before) changedTypes.add(before[1])
  }
  for (const id in previous.nodes) {
    if (nodes[id]) continue
    changedNodes.add(id)
    changedTypes.add(previous.nodes[id]![1])
  }

  const dirty: Page[] = []
  const clean: Page[] = []
  for (const page of pages) {
    const before = previous.pages[page.path]
    const isDirty =
      !before ||
      before.q !== queryHashes.get(page.path) ||
      before.n.some((id) => changedNodes.has(id)) ||
      before.c.some((type) =>
        type === ALL_TYPES ? changedNodes.size > 0 : changedTypes.has(type),
      ) ||
      !fs.existsSync(generatePageDataPath(publicDir, page.path))
    ;(isDirty ? dirty : clean).push(page)
  }
  return { dirty, clean, queryHashes }
}

/** Digest of everything the HTML/page-data of a page depends on (besides the renderer). */
export function htmlDigest(page: Page, slicesMap: Record<string, string>, resultHash: string) {
  return hashString(
    `${page.componentChunkName}|${page.matchPath ?? ""}|${resultHash}|${JSON.stringify(slicesMap)}`,
  )
}

/** The query result (`{ data, pageContext }` JSON) of a page from its existing page-data.json. */
export function readCachedResult(publicDir: string, pagePath: string): string | undefined {
  try {
    const pageData = JSON.parse(fs.readFileSync(generatePageDataPath(publicDir, pagePath), "utf8"))
    return pageData?.result === undefined ? undefined : JSON.stringify(pageData.result)
  } catch {
    return undefined
  }
}
