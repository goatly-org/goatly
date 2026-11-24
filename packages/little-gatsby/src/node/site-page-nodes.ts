import fs from "node:fs"
import path from "node:path"
import { isMainThread } from "node:worker_threads"
import {
  getDataStore,
  getSitePageReadWatcher,
  SITE_PAGE_ID_PREFIX,
  watchSitePageReads,
} from "./datastore"
import { ALL_TYPES } from "./query/dependencies"
import { getCacheLayout } from "./cache"
import { writeStateFile } from "./cache-layout"
import { getNodeChangeCount, store, type Action } from "./redux"
import { reporter } from "./reporter"
import { createContentDigest } from "./utils/content-digest"
import type { Page } from "./types"

/**
 * SitePage nodes (Gatsby's internal-data-bridge creates one per page; sites query them as
 * `allSitePage` / `sitePage`, e.g. gatsby-plugin-sitemap in onPostBuild) cost every build a content
 * digest and a datastore write per page (a touch on warm builds), and most sites never read them.
 * So they are created once something can read them:
 *
 * - Until then createPage creates none. The first read – a query or `nodeModel` call on nodes of
 *   type SitePage (also through an interface or union), `getNode("SitePage …")`,
 *   `getNodesByType("SitePage")`, `getNodes()`, a node action on a SitePage node – creates the nodes
 *   of all pages created so far, in one batch and in page order, before the read is answered. From
 *   then on createPage creates them, as before.
 * - Page and static queries that select SitePage nodes are found when they are compiled (before
 *   query workers get the nodes).
 * - Query workers can't create nodes: a page whose query reads SitePage nodes in a worker whose
 *   nodes have none (e.g. a resolver calling `nodeModel.findAll({ type: "SitePage" })`) is built
 *   again once the main thread created them (see `createSitePageDeferrals`).
 * - Whether they were read is kept in `.cache` with the nodes: a build after one that read them
 *   creates them from the start (warm builds touch them like before), and the persisted SitePage
 *   nodes of a build that did not read them are deleted (once).
 *
 * LITTLE_GATSBY_LAZY_SITE_PAGE_NODES=false creates them from the start in every build (as before).
 */

const PLUGIN = { name: "internal-data-bridge" }
const RECORD_VERSION = 1
/** `false`: createPage creates SitePage nodes from the start (for read paths that aren't noticed) */
export const LAZY_SITE_PAGE_NODES_ENV = "LITTLE_GATSBY_LAZY_SITE_PAGE_NODES"

interface State {
  /** createPage creates SitePage nodes */
  created: boolean
  /** something read SitePage nodes in this process (or in a query worker of this build) */
  read: boolean
  /** the page queries of the last build depend on SitePage nodes */
  dependedOn: boolean
  /** node changes made by creating the nodes of existing pages (see `materializedChanges`) */
  materialized: number
  /**
   * Query workers: whether their nodes include SitePage nodes, and the reads that found none (the
   * pages whose queries ran meanwhile are built again, see `createSitePageDeferrals`)
   */
  worker?: { available: boolean; misses: number }
}

let state: State = initialState()

function initialState(): State {
  return {
    created: false,
    read: false,
    dependedOn: false,
    materialized: 0,
    // (until a query worker started: its nodes are read-only, it never creates them)
    worker: isMainThread ? undefined : { available: false, misses: 0 },
  }
}

function onRead(read: string) {
  const worker = state.worker
  if (worker) {
    state.read = true
    if (worker.available) watchSitePageReads(null)
    else worker.misses++
    return
  }
  // (first: creating the nodes reads none, but plugins listening to its actions may)
  watchSitePageReads(null)
  if (!state.read) {
    state.read = true
    reporter.verbose(`SitePage nodes are read (${read})`)
  }
  if (!state.created) createNodesOfExistingPages(read)
}

/**
 * Starts the SitePage nodes of a build or develop process (main thread), once the persisted nodes
 * are restored (`restored`): createPage creates them from the start when the build that persisted
 * them read them, or with LITTLE_GATSBY_LAZY_SITE_PAGE_NODES=false.
 */
export function startSitePageNodes(options: { cacheDir: string; restored: boolean }) {
  state.worker = undefined
  if (process.env[LAZY_SITE_PAGE_NODES_ENV] === "false") {
    state.created = true
    reporter.verbose(`SitePage nodes are created up front (${LAZY_SITE_PAGE_NODES_ENV}=false)`)
  } else if (options.restored && readSitePageRecord(options.cacheDir)) {
    state.created = true
    reporter.verbose("SitePage nodes are created up front: the previous build read them")
  }
  // (reads before the nodes were restored count, too: they created the nodes of no page)
  watchSitePageReads(state.read && state.created ? null : onRead)
}

/** query workers: whether the nodes they loaded include SitePage nodes */
export function startWorkerSitePageNodes(options: { available: boolean }) {
  state = initialState()
  state.worker = { available: options.available, misses: 0 }
  watchSitePageReads(onRead)
}

/** a fresh state (tests: with a fresh store) */
export function resetSitePageNodes() {
  state = initialState()
  watchSitePageReads(onRead)
}

/** something read SitePage nodes (e.g. a query worker): they are created now, if they aren't yet */
export function readSitePageNodes(read: string) {
  if (!state.worker && !(state.read && state.created)) onRead(read)
}

/** createPage creates SitePage nodes (they were read, or wanted from the start) */
export function sitePageNodesCreated() {
  return state.created
}

/** whether SitePage nodes were read in this process (a query worker: since it started) */
export function sitePageNodesWereRead() {
  return state.read
}

/** query workers: reads of SitePage nodes their nodes don't have */
export function sitePageNodeMisses() {
  return state.worker?.misses ?? 0
}

/**
 * Query workers whose nodes have no SitePage nodes (call once the worker started): which pages they
 * leave to the main thread, which builds them once it created the nodes.
 *
 * - A query that read SitePage nodes is left. So is any query that ran meanwhile (queries run
 *   concurrently: the read may have been its), and later pages with one of these queries are left
 *   without running it (it most likely reads them again) – unless the query ran without a read
 *   before (e.g. the template of most pages, running next to the one that reads them). Leaving a
 *   page that didn't read them only costs building it later.
 * - When SitePage nodes were read while the worker started (e.g. by createResolvers), every query
 *   is left: none of this worker's results can be trusted.
 *
 * Pages without a query read no nodes. Workers whose nodes have SitePage nodes leave none.
 */
export function createSitePageDeferrals() {
  const all = sitePageNodeMisses() > 0
  /** queries that ran meanwhile reads found none, and never without one */
  const queries = new Set<number>()
  /** queries that ran without a read */
  const clean = new Set<number>()
  return {
    /** the page's query (index) is not run: the page is left to the main thread */
    skip: (query: number) => all || queries.has(query),
    /** before a query runs: what `missed` compares with */
    start: () => sitePageNodeMisses(),
    /** after the query ran: whether its page is left to the main thread */
    missed(start: number, query: number) {
      if (sitePageNodeMisses() === start) {
        clean.add(query)
        return false
      }
      if (!clean.has(query)) queries.add(query)
      return true
    },
  }
}

/**
 * Node changes made by creating the SitePage nodes of existing pages, so far: no query that ran
 * before read these nodes (it would have created them), so the node states incremental query
 * running saved before can take them.
 */
export function materializedChanges() {
  return state.materialized
}

/** the page queries depend on SitePage nodes (the next build wants them from the start) */
export function sitePageNodesDependedOn(pages: Record<string, { n: string[]; c: string[] }>) {
  for (const path in pages) {
    const { n, c } = pages[path]!
    if (
      c.includes("SitePage") ||
      c.includes(ALL_TYPES) ||
      n.some((id) => id.startsWith(SITE_PAGE_ID_PREFIX))
    ) {
      state.dependedOn = true
      return true
    }
  }
  return false
}

/**
 * The node types with nodes, with SitePage when the pages' SitePage nodes would exist (they are
 * created when read)
 */
export function withSitePageType(types: string[]): string[] {
  if (types.includes("SitePage")) return types
  const pending = state.worker
    ? !state.worker.available
    : !state.created && store.getState().pages.size > 0
  return pending ? [...types, "SitePage"] : types
}

/** runs `fn` without reporting the SitePage nodes it reads (little-gatsby's own SitePage code) */
export function withoutSitePageReads<T>(fn: () => T): T {
  const watcher = getSitePageReadWatcher()
  if (watcher === null) return fn()
  watchSitePageReads(null)
  try {
    return fn()
  } finally {
    watchSitePageReads(watcher)
  }
}

/** The SitePage node of a page, like Gatsby's internal-data-bridge creates it. */
function sitePageNode(page: Page): any {
  const { updatedAt: _u, ...nodeData } = page
  const node: any = {
    ...nodeData,
    pageContext: page.context,
    id: `${SITE_PAGE_ID_PREFIX}${page.path}`,
    parent: null,
    children: [],
    internal: { type: "SitePage", contentDigest: "" },
  }
  delete node.context
  node.internal.contentDigest = createContentDigest({ ...node, internal: undefined })
  return node
}

/**
 * The actions that create (or touch, when unchanged) the SitePage node of a page created with
 * createPage – none while SitePage nodes aren't created.
 */
export function sitePageNodeActions(
  page: Page,
  actionOptions: Record<string, unknown>,
  nextCounter: () => number,
): Action[] {
  if (!state.created) return []
  const node = sitePageNode(page)
  // (the store itself: little-gatsby's own reads of SitePage nodes are no reads)
  const ds = getDataStore()
  const digest = node.internal.contentDigest
  const unchanged =
    typeof ds.getNodeDigest === "function" ? ds.getNodeDigest(node.id) === digest : false
  const oldNode = unchanged ? undefined : ds.getNode(node.id)
  if (unchanged || (oldNode && oldNode.internal.contentDigest === digest)) {
    return [{ ...actionOptions, type: "TOUCH_NODE", plugin: PLUGIN, payload: node.id }]
  }
  node.internal.owner = PLUGIN.name
  node.internal.counter = nextCounter()
  return [{ ...actionOptions, type: "CREATE_NODE", plugin: PLUGIN, oldNode, payload: node }]
}

/** deletes the SitePage node of a deleted page */
export function deleteSitePageNode(pagePath: string) {
  const node = getDataStore().getNode(`${SITE_PAGE_ID_PREFIX}${pagePath}`)
  if (node) store.dispatch({ type: "DELETE_NODE", plugin: PLUGIN, payload: node })
}

/** creates the SitePage nodes of all pages created so far (the first read), in page order */
function createNodesOfExistingPages(read: string) {
  state.created = true
  const { pages } = store.getState()
  if (!pages.size) return
  const before = getNodeChangeCount()
  const nextCounter = () => store.getState().status.LAST_NODE_COUNTER + 1
  withoutSitePageReads(() => {
    for (const page of pages.values()) store.dispatch(sitePageNodeActions(page, {}, nextCounter))
  })
  state.materialized += getNodeChangeCount() - before
  reporter.verbose(`Created the SitePage nodes of ${pages.size} pages (${read})`)
}

const recordFile = (cacheDir: string) => path.join(cacheDir, "data", "site-page-nodes.json")

/**
 * Whether the build that persisted the nodes read SitePage nodes (or its queries depended on them):
 * then this build creates them from the start.
 */
export function readSitePageRecord(cacheDir: string): boolean {
  try {
    const record = JSON.parse(fs.readFileSync(recordFile(cacheDir), "utf8"))
    return record?.version === RECORD_VERSION && record.wanted === true
  } catch {
    return false
  }
}

/** saves whether SitePage nodes are wanted, with the persisted nodes */
export function writeSitePageRecord(cacheDir: string) {
  const file = recordFile(cacheDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeStateFile(
    file,
    JSON.stringify({ version: RECORD_VERSION, wanted: state.read || state.dependedOn }),
    getCacheLayout(),
  )
}

// (until bootstrap knows whether they are wanted: created on the first read)
watchSitePageReads(onRead)
