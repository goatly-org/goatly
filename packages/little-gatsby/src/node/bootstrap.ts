import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { isMainThread } from "node:worker_threads"
import { apiRunnerNode, waitForCascade } from "./api-runner"
import {
  closeCaches,
  commitCacheRun,
  DAMAGE_MARKER,
  getCache,
  getCacheLayout,
  mergeCacheRuns,
  openPluginCache,
  readCacheDamage,
  setCacheLayout,
  setCacheRoot,
  setCacheRun,
  setJobMark,
  setPermanentCacheWrites,
  startCacheRun,
  vacuumCaches,
} from "./cache"
import { markUnsynced, syncCache, UNSYNCED_MARKER } from "./cache-sync"
import { releaseCoreUtilsMutexes } from "./compat/core-utils-lmdb"
import {
  detectCacheLayout,
  hasLegacyCacheFormat,
  LEGACY_PARTITIONED_PLUGIN_CACHE_DIR,
  PARTITIONED_PLUGIN_CACHE_DIR,
  resolveCacheLayout,
  writeFileIfChanged,
  type CacheLayout,
} from "./cache-layout"
import { loadConfigFile, normalizeConfig, readSitePackageJson, reportIgnoredConfig } from "./config"
import { getDataStore, getNode, LogFileDataStore, setDataStore, type DataStore } from "./datastore"
import { createDataBridgePlugin, createProd404Plugin } from "./internal-plugins/data-bridge"
import { createPageCreatorPlugin } from "./internal-plugins/page-creator"
import { reportNotFoundPages } from "./not-found-pages"
import { loadPlugins } from "./plugins/load-plugins"
import { extractAndCompileQueries, type CompiledQueries } from "./query/compile"
import { graphqlForApis } from "./query/graphql-runner"
import { emitter, getChangedNodeTypes, store } from "./redux"
import { reporter } from "./reporter"
import {
  buildSchema,
  getInferenceMetadata,
  setInferenceBaseline,
  setInferenceSnapshot,
} from "./schema"
import type { TypeMetadata } from "./schema/infer"
import { clearQueryEngineCaches } from "./schema/query-engine"
import { deleteNode } from "./actions"
import {
  sitePageNodesCreated,
  startSitePageNodes,
  startWorkerSitePageNodes,
  withoutSitePageReads,
  writeSitePageRecord,
} from "./site-page-nodes"
import { registerGatsbyModuleHooks } from "./compat/module-hooks"
import { useRenderer, type RendererDescriptor } from "./renderer"
import { createContentDigest } from "./utils/content-digest"
import { resolveApiFile, TEMP_MODULE } from "./loader/import-module"
import { runtimeName } from "./utils/runtime"
import { openBuildState } from "./build/state"
import type { Node } from "./types"

export interface BootstrapOptions {
  directory: string
  command: "build" | "develop"
  prefixPaths?: boolean
  host?: string
  port?: number
  verbose?: boolean
  /** Do not run createPages & query extraction (used by tests) */
  skipPages?: boolean
}

export interface BootstrapResult {
  queries: CompiledQueries
  cacheRestored: boolean
}

const LITTLE_GATSBY_VERSION = "0.1.0"
const DEFAULT_EXTENSIONS = [".mjs", ".js", ".jsx", ".wasm", ".json", ".tsx", ".ts"]

async function loadEnvFiles(directory: string, command: string) {
  const mode =
    process.env.GATSBY_ACTIVE_ENV ||
    process.env.NODE_ENV ||
    (command === "build" ? "production" : "development")
  // (imported here: query workers never load vite)
  const { loadEnv } = await import("vite")
  const env = loadEnv(mode, directory, "")
  for (const [key, value] of Object.entries(env))
    if (process.env[key] === undefined) process.env[key] = value
}

/** whether the nodes of the previous build were restored from the cache (main thread) */
export let datastoreRestored = false
/**
 * Marker of the restored nodes: written after a completed build persisted them (and stored in its
 * query state), removed as soon as a process may change them – incremental builds only trust
 * node changes recorded relative to nodes they know (develop or a failed build may have changed
 * the store, e.g. the sqlite store writes in place).
 */
export let restoredGeneration: string | undefined

const generationFile = (cacheDir: string) => path.join(cacheDir, "data", "nodes-generation")
/** inference results of the persisted nodes (types are only scanned again when they changed) */
const inferenceStateFile = (cacheDir: string) => path.join(cacheDir, "data", "inference-state.v8")
const INFERENCE_STATE_VERSION = 1

function computeCacheKey(directory: string): string {
  const { flattenedPlugins, config } = store.getState()
  const files: string[] = []
  for (const base of ["gatsby-config", "gatsby-node"]) {
    const f = resolveApiFile(directory, base)
    if (f) files.push(fs.readFileSync(f, "utf8"))
  }
  // the site's dependencies (e.g. an upgraded resolver library)
  for (const name of [
    "package.json",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lock",
  ]) {
    try {
      files.push(fs.readFileSync(path.join(directory, name), "utf8"))
    } catch {}
  }
  // local plugins: all their files (like Gatsby, which hashes the directory of unversioned plugins)
  for (const p of flattenedPlugins) {
    if (!p.resolve || p.resolve.includes("node_modules") || !path.isAbsolute(p.resolve)) continue
    // (the site itself: gatsby-config/gatsby-node are hashed above)
    if (p.name === "default-site-plugin" || path.resolve(p.resolve) === path.resolve(directory))
      continue
    files.push(...readPluginFiles(p.resolve))
  }
  return createContentDigest({
    version: LITTLE_GATSBY_VERSION,
    runtime: runtimeName.split(".")[0],
    plugins: flattenedPlugins.map((p) => `${p.name}@${p.version}:${safeJson(p.pluginOptions)}`),
    trailingSlash: config.trailingSlash,
    files,
  })
}

/** contents of a local plugin's source files (bounded: 2,000 files of up to 2 MB) */
function readPluginFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= 2000) return
      // (not importModule's temp modules: one a terminated worker left would change the key)
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        TEMP_MODULE.test(entry.name)
      )
        continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        try {
          if (fs.statSync(full).size <= 2 * 1024 * 1024)
            out.push(`${path.relative(dir, full)}\0${fs.readFileSync(full, "utf8")}`)
        } catch {}
      }
    }
  }
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) walk(dir)
  return out
}

function safeJson(v: unknown) {
  try {
    return JSON.stringify(v, (_k, val) =>
      typeof val === "function" ? String(val) : val instanceof RegExp ? String(val) : val,
    )
  } catch {
    return ""
  }
}

function findRootAncestor(node: Node): Node {
  let current = node
  const seen = new Set<string>()
  while (current.parent && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = getNode(current.parent)
    if (!parent) break
    current = parent
  }
  return current
}

/**
 * Deletes nodes whose root ancestor was not created/touched during sourcing (Gatsby semantics).
 * Stores with type and parent indexes (lazy stores) are checked without loading every node, and
 * stores that know the nodes' owners skip the nodes of stateful source plugins without loading
 * them.
 */
export function deleteStaleNodes() {
  const { nodesTouched, statefulSourcePlugins } = store.getState()
  const ds = getDataStore()
  const stale: Node[] = []
  const isStateful = (node: Node | undefined) =>
    !!node && statefulSourcePlugins.has(node.internal.owner ?? "")
  /** true when the store knows the node's owner and it is stateful (nothing is read) */
  const ownerIsStateful = (id: string) => {
    const owner = statefulSourcePlugins.size ? ds.getNodeOwner?.(id) : undefined
    return owner !== undefined && statefulSourcePlugins.has(owner)
  }
  if (typeof ds.getNodeIdsByType === "function" && typeof ds.getNodeParent === "function") {
    const rootIdOf = (id: string) => {
      const seen = new Set<string>()
      let current = id
      for (;;) {
        seen.add(current)
        const parent = ds.getNodeParent!(current)
        if (!parent || seen.has(parent) || ds.getNodeType?.(parent) === undefined) return current
        current = parent
      }
    }
    for (const type of ds.getTypes()) {
      // (SitePage nodes of removed pages: see deleteOrphanSitePages)
      if (type === "SitePage") continue
      for (const id of ds.getNodeIdsByType(type)) {
        const rootId = rootIdOf(id)
        if (nodesTouched.has(rootId)) continue
        if (ownerIsStateful(id) || (rootId !== id && ownerIsStateful(rootId))) continue
        const node = getNode(id)
        if (!node || isStateful(node) || isStateful(getNode(rootId))) continue
        stale.push(node)
      }
    }
  } else {
    for (const node of ds.iterateNodes()) {
      if (node.internal.type === "SitePage" || isStateful(node)) continue
      const root = findRootAncestor(node)
      if (!nodesTouched.has(root.id) && !isStateful(root)) stale.push(node)
    }
  }
  for (const node of stale)
    if (getNode(node.id)) deleteNode(node, { name: node.internal.owner ?? "internal" })
  if (stale.length) reporter.verbose(`Deleted ${stale.length} stale nodes`)
}

/**
 * SitePage nodes of pages that were not created again (unchanged pages keep their node) – all of
 * them while SitePage nodes aren't created (the persisted nodes of a build that read them).
 */
function deleteOrphanSitePages() {
  const { pages } = store.getState()
  const ds = getDataStore()
  const ids =
    typeof ds.getNodeIdsByType === "function"
      ? ds.getNodeIdsByType("SitePage")
      : [...ds.iterateNodesByType("SitePage")].map((n) => n.id)
  const created = sitePageNodesCreated()
  let deleted = 0
  withoutSitePageReads(() => {
    for (const id of ids) {
      if (created && id.startsWith("SitePage ") && pages.has(id.slice("SitePage ".length))) continue
      deleteNode(id, { name: "internal-data-bridge" })
      deleted++
    }
  })
  if (deleted)
    reporter.verbose(
      created
        ? `Deleted ${deleted} SitePage nodes of removed pages`
        : `Deleted ${deleted} SitePage nodes: the previous build did not read them`,
    )
}

/** Deletes the plugin caches (`cache`, `getCache`) and the given other entries of `.cache`. */
function deleteCaches(cacheDir: string, other: string[] = []) {
  // (the plugin cache database is open: close it before deleting it)
  closeCaches()
  for (const sub of [
    ...other,
    "caches",
    PARTITIONED_PLUGIN_CACHE_DIR,
    LEGACY_PARTITIONED_PLUGIN_CACHE_DIR,
    "caches.sqlite",
    "caches.sqlite-wal",
    "caches.sqlite-shm",
    // (last: a deletion that fails part way leaves it for the next start)
    DAMAGE_MARKER,
  ])
    fs.rmSync(path.join(cacheDir, sub), { recursive: true, force: true })
  setCacheRoot(cacheDir)
  // (the run's log was deleted with the database: the run starts again in the new one)
  startCacheRun()
}

/** Whether `dir` has no entries; also when it is missing or not a readable directory. */
function isMissingOrEmpty(dir: string): boolean {
  let handle: fs.Dir | undefined
  try {
    // (reads one entry, not the whole listing)
    handle = fs.opendirSync(dir)
    return handle.readSync() === null
  } catch {
    return true
  } finally {
    handle?.closeSync()
  }
}

async function initDataStore(
  config: ReturnType<typeof normalizeConfig>,
  cacheDir: string,
): Promise<DataStore> {
  let ds: DataStore
  const { cacheLayout } = config
  if (typeof config.datastore === "function") ds = await config.datastore({ cacheDir, cacheLayout })
  else if (config.datastore) ds = config.datastore
  else ds = new LogFileDataStore({ cacheDir, segmented: cacheLayout === "partitioned" })
  setDataStore(ds)
  return ds
}

async function loadSiteAndPlugins(
  directory: string,
  options: Pick<BootstrapOptions, "command" | "prefixPaths" | "host" | "port" | "verbose">,
  dirs: { cacheDir: string; publicDir: string },
  /** query workers: the main thread's resolved renderer (`null`: the built-in one) */
  renderer?: RendererDescriptor | null,
) {
  const { cacheDir, publicDir } = dirs
  let activity = reporter.activityTimer("load gatsby config")
  activity.start()
  const { config: rawConfig } = await loadConfigFile(directory)
  const config = normalizeConfig(typeof rawConfig === "function" ? await rawConfig({}) : rawConfig)
  // before any plugin code is loaded: the renderer's Node hooks apply to it
  try {
    await useRenderer(renderer === undefined ? config.renderer : (renderer ?? undefined), directory)
  } catch (e) {
    reporter.panic((e as Error).message, e as Error)
  }
  // custom reporter transports (worker threads forward their output to the main thread instead)
  if (config.reporter && isMainThread && reporter.transportSource !== "api")
    reporter.setTransports(config.reporter, "config")
  reportIgnoredConfig(config)
  const sitePackageJson = readSitePackageJson(directory)
  store.dispatch({
    type: "SET_PROGRAM",
    payload: {
      directory,
      command: options.command,
      sitePackageJson,
      // like Gatsby, `develop` serves the site without the path prefix
      prefixPaths:
        options.command !== "develop" &&
        (!!options.prefixPaths || process.env.PREFIX_PATHS === "true"),
      host: options.host ?? "localhost",
      port: options.port ?? 8000,
      verbose: !!options.verbose,
      extensions: DEFAULT_EXTENSIONS,
      browserslist: [],
      publicDir,
      cacheDir,
    },
  })
  activity.end()

  activity = reporter.activityTimer("load plugins")
  activity.start()
  const flattenedPlugins = await loadPlugins({
    rootDir: directory,
    plugins: config.plugins,
    // themes add their siteMetadata to it
    siteMetadata: config.siteMetadata,
    internalPluginsBefore: [createDataBridgePlugin(), createProd404Plugin()],
    createPageCreator: (opts) => createPageCreatorPlugin(opts),
  })
  store.dispatch({ type: "SET_SITE_CONFIG", payload: { ...config } })
  store.dispatch({ type: "SET_SITE_FLATTENED_PLUGINS", payload: flattenedPlugins })
  activity.end()

  // resolvable extensions (e.g. .mdx from gatsby-plugin-mdx)
  const extraExtensions = (
    await apiRunnerNode("resolvableExtensions", { traceId: "initial-resolvableExtensions" })
  ).flat() as string[]
  store.dispatch({
    type: "SET_PROGRAM",
    payload: {
      extensions: [
        ...new Set([
          ...DEFAULT_EXTENSIONS,
          ...extraExtensions.filter((e) => typeof e === "string"),
        ]),
      ],
    },
  })

  return { config }
}

/**
 * Runs Gatsby's bootstrap sequence:
 * config → plugins → onPreInit → cache → onPluginInit → onPreBootstrap →
 * createSchemaCustomization → sourceNodes → schema (setFieldsOnGraphQLNodeType, createResolvers) →
 * createPages → createPagesStatefully → query extraction → onPostBootstrap.
 */
export async function bootstrap(options: BootstrapOptions): Promise<BootstrapResult> {
  const directory = path.resolve(options.directory)
  const cacheDir = path.join(directory, ".cache")
  const publicDir = path.join(directory, "public")
  const metaFile = path.join(cacheDir, "little-gatsby-cache.json")
  // like Gatsby: an earlier run's .cache without public/ (e.g. a CI or Docker cache of .cache
  // only) is incomplete and deleted below. Plugins skip work on cache hits whose results are files
  // in public/ (remark sub-plugins writing images and linked files). Unlike Gatsby, an empty
  // public/ counts as missing: a BuildKit cache mount's directory always exists. Checked before
  // plugins, Vite or the build can write to public/.
  const publicDirMissing = isMissingOrEmpty(publicDir)
  // (before plugins use the cache: plugin caches written by an earlier run)
  const pluginCacheExisted = [
    "caches",
    "caches.sqlite",
    PARTITIONED_PLUGIN_CACHE_DIR,
    LEGACY_PARTITIONED_PLUGIN_CACHE_DIR,
  ].some((sub) => fs.existsSync(path.join(cacheDir, sub)))
  const cacheIncomplete = publicDirMissing && (pluginCacheExisted || fs.existsSync(metaFile))

  if (process.cwd() !== directory) process.chdir(directory)
  if (options.verbose) reporter.setVerbose(true)
  reporter.isBuild = options.command === "build"
  await loadEnvFiles(directory, options.command)
  registerGatsbyModuleHooks({ build: options.command === "build" })

  fs.mkdirSync(cacheDir, { recursive: true })
  // the plugin cache is opened before gatsby-config is loaded: in the layout an earlier run left
  // (switched below when gatsby-config asks for another one)
  const previousLayout = detectCacheLayout(cacheDir)
  const legacyFormat = hasLegacyCacheFormat(cacheDir)
  setCacheLayout(previousLayout ?? resolveCacheLayout())
  setCacheRoot(cacheDir)
  // An earlier run that the system went down during (an OS crash, a power loss) may have left any
  // file of .cache torn, unnoticed: .cache is deleted before this run writes to it (see
  // markUnsynced), except the list of the pages earlier builds wrote (their files are removed once
  // the pages are gone). Every page is rendered again.
  const interrupted = markUnsynced(cacheDir, () => {
    const buildState = openBuildState(cacheDir)
    const written = Object.keys(buildState.readHtml()?.pages ?? {})
    deleteCaches(
      cacheDir,
      fs.readdirSync(cacheDir).filter((name) => name !== UNSYNCED_MARKER),
    )
    buildState.markHtmlPending(null, written)
  })
  // A cache that a thread found damaged (its marker, see recordCacheDamage), or that this start
  // finds damaged, is deleted before any plugin runs, as after a changed cache key below: one cold
  // build, nodes included.
  // gatsby-core-utils mutexes left by an interrupted run (before any plugin runs)
  let damage = readCacheDamage(cacheDir) ?? releaseCoreUtilsMutexes(cacheDir)
  // before any plugin code runs: reverts the plugin cache writes that were never committed, i.e.
  // not made before a node persist that completed (commitCacheRun). This run's writes become
  // permanent with its nodes (persistState), except most of what gatsby build writes after
  // sourcing, in the single layout (setPermanentCacheWrites).
  const reverted = damage === undefined ? startCacheRun() : 0
  damage ??= readCacheDamage(cacheDir)
  if (damage !== undefined) deleteCaches(cacheDir, ["data"])

  let activity: ReturnType<typeof reporter.activityTimer>
  const { config } = await loadSiteAndPlugins(directory, options, { cacheDir, publicDir })
  // (reported once gatsby-config's reporter transports are set)
  if (damage !== undefined)
    reporter.warn(
      `The cache was damaged and has been deleted, this run starts without it: ${damage}`,
    )
  if (interrupted)
    reporter.warn(
      "The cache has been deleted, this run starts without it: the system restarted before an earlier run's writes to it reached the disk (e.g. a power loss while it ran, or a reboot after it failed)",
    )
  if (reverted) {
    const entries = reverted === 1 ? "entry" : "entries"
    reporter.info(
      `Reverted ${reverted} plugin cache ${entries} written after the last run that saved its nodes`,
    )
  }
  // another layout keeps its files elsewhere: switching starts with an empty cache (the build state
  // of the other layout is not trusted either, see openBuildState). So does an earlier format of
  // the partitioned plugin cache: its nodes would not match the new, empty plugin cache.
  const layoutSwitched =
    (!!previousLayout && previousLayout !== config.cacheLayout) ||
    (legacyFormat && config.cacheLayout === "partitioned")
  if (layoutSwitched || config.cacheLayout !== getCacheLayout()) {
    if (layoutSwitched)
      reporter.info(
        previousLayout === config.cacheLayout
          ? `The "${config.cacheLayout}" cache layout's format changed – deleting the cache`
          : `Using the "${config.cacheLayout}" cache layout – deleting the cache`,
      )
    setCacheLayout(config.cacheLayout)
    // (also when nothing was detected: the plugin cache opened above)
    deleteCaches(cacheDir, layoutSwitched ? ["data"] : [])
  }
  await apiRunnerNode("onPreInit", {})

  // cache invalidation when plugins / config / gatsby-node changed or public/ is missing or empty
  activity = reporter.activityTimer("initialize cache")
  activity.start()
  const cacheKey = computeCacheKey(directory)
  let previousKey: string | undefined
  try {
    previousKey = JSON.parse(fs.readFileSync(metaFile, "utf8")).cacheKey
  } catch {}
  const keyChanged = !!previousKey && previousKey !== cacheKey
  if (keyChanged)
    reporter.info("We've detected changes to plugins, config or gatsby-node – deleting the cache")
  if (cacheIncomplete)
    reporter.info(
      "We've detected an incomplete cache (public is missing or empty) – deleting the cache",
    )
  if (keyChanged || cacheIncomplete) deleteCaches(cacheDir, ["data"])
  const cacheDeleted =
    layoutSwitched || keyChanged || cacheIncomplete || damage !== undefined || interrupted
  // like Gatsby, for both commands: develop writes nothing to public/, and an empty public/ would
  // delete the cache on every start. (after the deletion, so a run that stops before it still finds
  // the cache incomplete)
  fs.mkdirSync(path.join(publicDir, "static"), { recursive: true })
  const ds = await initDataStore(config, cacheDir)
  // a store without load() starts empty on every run, and the plugin caches are kept for it (the
  // rule below needs load()): e.g. a source plugin's sync token then makes it fetch only what
  // changed since. Only when an earlier run's caches are kept: not on a fresh or cleaned .cache,
  // nor after a changed cache key or an incomplete cache deleted them.
  if (!ds.load && pluginCacheExisted && !cacheDeleted)
    reporter.warn(
      `The datastore${ds.name ? ` "${ds.name}"` : ""} does not restore nodes (no load()), but ` +
        "the plugin caches of an earlier run are kept: source plugins that keep a sync token in " +
        "their cache can miss content in this run. Use a datastore that restores its nodes (the " +
        "default logfile store or SQLite) or run `gatsby clean` before each run.",
    )
  const cacheRestored =
    previousKey === cacheKey && !cacheDeleted && ds.load ? await ds.load() : false
  // A store that keeps nodes restored none (the run that wrote the plugin caches did not persist
  // its nodes, or the cache key is missing): the plugin caches go too. They may describe nodes that
  // are gone, e.g. a source plugin's sync token makes it fetch only what changed since. (Gatsby
  // deletes both when its plugins hash is missing. Stores without load() keep them, see above.)
  if (!cacheRestored && ds.load && pluginCacheExisted && !cacheDeleted) {
    reporter.info("No nodes were restored from the cache – deleting the plugin caches")
    deleteCaches(cacheDir)
  }
  // (load() fills the store without node actions)
  clearQueryEngineCaches()
  datastoreRestored = cacheRestored
  restoredGeneration = undefined
  if (cacheRestored) {
    try {
      restoredGeneration = fs.readFileSync(generationFile(cacheDir), "utf8").trim() || undefined
    } catch {}
    let max = 0
    if (typeof ds.getMaxNodeCounter === "function") max = ds.getMaxNodeCounter()
    else
      for (const n of ds.iterateNodes())
        if ((n.internal.counter ?? 0) > max) max = n.internal.counter ?? 0
    store.getState().status.LAST_NODE_COUNTER = max
    reporter.verbose(`Restored ${ds.countNodes()} nodes from cache`)
  }
  // SitePage nodes: created from the start when the build that persisted the nodes read them
  startSitePageNodes({ cacheDir, restored: cacheRestored })
  fs.rmSync(generationFile(cacheDir), { force: true })
  setInferenceBaseline(restoredGeneration ? readInferenceState(cacheDir) : undefined)
  writeFileIfChanged(metaFile, JSON.stringify({ cacheKey, version: LITTLE_GATSBY_VERSION }))
  // Like Gatsby: an empty .cache/fragments on every run. Plugins write the fragments the current
  // data needs (e.g. in onPreExtractQueries); stale ones – from removed plugins, older plugin
  // versions or a previous Gatsby build – would be extracted too (and conflict).
  fs.rmSync(path.join(cacheDir, "fragments"), { recursive: true, force: true })
  fs.mkdirSync(path.join(cacheDir, "fragments"), { recursive: true })
  activity.end()

  // Like Gatsby: once the cache is initialized. Before the invalidation above, plugins would read
  // values about to be deleted, and what they write would be deleted with them.
  await apiRunnerNode("onPluginInit", {})
  await apiRunnerNode("onPreBootstrap", {})

  // Like Gatsby: before sourcing, so plugins define their types (createTypes, field extensions,
  // third-party schemas) before any node is created – e.g. a source plugin reading them in
  // sourceNodes, or onCreateNode of a transformer that relies on them.
  // (the stale node GC below keeps the nodes created or touched from here on: also those of
  // createSchemaCustomization, which ran after the GC before)
  store.getState().nodesTouched.clear()
  activity = reporter.activityTimer("createSchemaCustomization")
  activity.start()
  await apiRunnerNode("createSchemaCustomization", { traceId: "initial-createSchemaCustomization" })
  activity.end()

  activity = reporter.activityTimer("source and transform nodes")
  activity.start()
  await apiRunnerNode("sourceNodes", {
    traceId: "initial-sourceNodes",
    waitForCascadingActions: true,
    webhookBody: {},
  })
  await waitForCascade("initial-sourceNodes")
  deleteStaleNodes()
  activity.setStatus(`${ds.countNodes()} nodes`)
  activity.end()

  activity = reporter.activityTimer("building schema")
  activity.start()
  await buildSchema()
  activity.end()

  let queries: CompiledQueries = {
    pageQueries: new Map(),
    staticQueries: new Map(),
    staticQueriesByFile: new Map(),
    fragments: new Map(),
    queries: new Map(),
    usesGraphqlTypes: false,
    errors: 0,
  }
  if (!options.skipPages) {
    activity = reporter.activityTimer("createPages")
    activity.start()
    await apiRunnerNode("createPages", {
      graphql: graphqlForApis,
      traceId: "initial-createPages",
      waitForCascadingActions: true,
    })
    await waitForCascade("initial-createPages")
    activity.end()
    activity = reporter.activityTimer("createPagesStatefully")
    activity.start()
    await apiRunnerNode("createPagesStatefully", {
      graphql: graphqlForApis,
      traceId: "initial-createPagesStatefully",
      waitForCascadingActions: true,
    })
    await waitForCascade("initial-createPagesStatefully")
    await waitForCascade()
    deleteOrphanSitePages()
    activity.setStatus(`${store.getState().pages.size} pages`)
    activity.end()
    reportNotFoundPages()

    activity = reporter.activityTimer("extract queries from components")
    activity.start()
    queries = await extractAndCompileQueries()
    activity.end()
  }

  await apiRunnerNode("onPostBootstrap", {})
  store.dispatch({ type: "BOOTSTRAP_FINISHED", payload: {} })
  reporter.info(`bootstrap finished - ${runtimeName}`)
  return { queries, cacheRestored }
}

/**
 * Bootstrap for query workers (parallel query running): loads config & plugins, restores nodes
 * from the datastore snapshot written by the main process, runs `onPluginInit` and rebuilds the
 * schema (createSchemaCustomization, setFieldsOnGraphQLNodeType, createResolvers).
 */
export async function bootstrapWorker(options: {
  directory: string
  prefixPaths?: boolean
  /** inference results of the main thread (v8 serialized) */
  inferenceFile?: string
  /**
   * The main thread's resolved renderer (`null`: the built-in one): a gatsby-config evaluated again
   * here could give other options (e.g. a random id), and the HTML cache key uses the main thread's
   */
  renderer?: RendererDescriptor | null
  /** the nodes include SitePage nodes (see `site-page-nodes.ts`) */
  sitePageNodes?: boolean
  /** the main thread's plugin cache run: the worker's writes become permanent with it */
  cacheRun?: number
  /** the main thread's job mark (`getJobMark`) */
  jobMark?: Int32Array
  /** the main thread's cache layout (the plugin cache is opened before gatsby-config is loaded) */
  cacheLayout?: CacheLayout
}) {
  const directory = path.resolve(options.directory)
  reporter.isBuild = true
  registerGatsbyModuleHooks({ build: true })
  const cacheDir = path.join(directory, ".cache")
  const publicDir = path.join(directory, "public")
  setCacheLayout(options.cacheLayout ?? resolveCacheLayout())
  setCacheRoot(cacheDir)
  // (the main thread only starts workers when it could open the plugin cache: a worker that keeps
  // its entries in memory would not see the main thread's – it fails to start instead)
  const pluginCache = openPluginCache()
  // (damaged: its reads are misses)
  if (!pluginCache.shared && !pluginCache.damaged)
    throw new Error(`query worker: could not open the plugin cache: ${pluginCache.error}`)
  setCacheRun(options.cacheRun)
  setJobMark(options.jobMark)
  // (single layout: its writes are permanent once written until the build creates a job, as the
  // main thread's after sourcing – see setPermanentCacheWrites. Also its onPluginInit's and
  // createSchemaCustomization's: they repeat the main thread's, unless the remote state changed in
  // between, e.g. gatsby-source-wordpress's md5 of the remote schema, which a successful build kept
  // before too, as Gatsby's workers do)
  setPermanentCacheWrites(true)
  const quiet = reporter.silent
  reporter.silent = true
  try {
    const { config } = await loadSiteAndPlugins(
      directory,
      { command: "build", prefixPaths: options.prefixPaths },
      { cacheDir, publicDir },
      options.renderer,
    )
    const ds = await initDataStore(config, cacheDir)
    if (!ds.load || !(await ds.load()))
      throw new Error("query worker: could not load the node snapshot")
    startWorkerSitePageNodes({ available: options.sitePageNodes !== false })
    clearQueryEngineCaches()
    // (with the sourced nodes restored – the main thread runs createSchemaCustomization before
    // sourcing; like Gatsby's query workers, which run it on the sourced nodes too)
    await apiRunnerNode("onPluginInit", {})
    await apiRunnerNode("createSchemaCustomization", {
      traceId: "initial-createSchemaCustomization",
    })
    let snapshot: Map<string, any> | undefined
    try {
      if (options.inferenceFile) snapshot = v8.deserialize(fs.readFileSync(options.inferenceFile))
    } catch {}
    setInferenceSnapshot(snapshot)
    try {
      await buildSchema()
    } finally {
      setInferenceSnapshot(undefined)
    }
  } finally {
    reporter.silent = quiet
  }
}

/**
 * Persists plugin caches and nodes, and makes the run's plugin cache writes permanent with the
 * nodes. `generation`: the marker of a completed build (see `restoredGeneration`), written once the
 * nodes are on disk. Then closes the plugin caches and syncs `.cache` (`syncCache`): nothing may
 * write to it after this call.
 */
export async function persistState(generation?: string) {
  const { cacheDir } = store.getState().program
  // the marker only ever describes nodes written by the build that wrote it (e.g. a build that
  // finished while develop was running must not vouch for develop's nodes)
  if (!generation && cacheDir) {
    fs.rmSync(generationFile(cacheDir), { force: true })
    fs.rmSync(inferenceStateFile(cacheDir), { force: true })
  }
  // (the plugin cache writes made before persist() is called become permanent with its nodes; what
  // a run writes later is reverted by the next start unless a later persistState commits it)
  await commitCacheRun(() => getDataStore().persist?.())
  // (the end of a build or of develop: no query workers are running)
  mergeCacheRuns()
  if (cacheDir) writeSitePageRecord(cacheDir)
  if (generation) {
    fs.mkdirSync(path.join(cacheDir, "data"), { recursive: true })
    writeInferenceState(cacheDir)
    fs.writeFileSync(generationFile(cacheDir), generation)
  }
  // (after the records of the build: they don't wait for the pass or for the lock it takes)
  vacuumCaches()
  if (cacheDir) {
    // the end of a build or of develop: what the run wrote to .cache, through to the disk (once the
    // plugin caches are closed: the last connection writes its WAL into the database file)
    closeCaches()
    syncCache(cacheDir)
  }
}

/**
 * Read only with a restored marker. Written before the marker and removed with it (the marker is
 * removed when a run starts): it belongs to the nodes the marker vouches for. (Without the
 * generation, which would change the file with every build.)
 */
function readInferenceState(cacheDir: string): Map<string, TypeMetadata> | undefined {
  try {
    const state = v8.deserialize(fs.readFileSync(inferenceStateFile(cacheDir)))
    if (state?.version === INFERENCE_STATE_VERSION)
      return state.metadata as Map<string, TypeMetadata>
  } catch {}
  return undefined
}

function writeInferenceState(cacheDir: string) {
  const file = inferenceStateFile(cacheDir)
  const metadata = getInferenceMetadata()
  if (!metadata) {
    fs.rmSync(file, { force: true })
    return
  }
  // without the types that changed after the schema was built (e.g. SitePage)
  const changed = getChangedNodeTypes()
  const valid = new Map([...metadata].filter(([type]) => !changed.has(type)))
  writeFileIfChanged(file, v8.serialize({ version: INFERENCE_STATE_VERSION, metadata: valid }))
}

export { emitter, getCache }
