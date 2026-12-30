import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { performance } from "node:perf_hooks"
import { isMainThread } from "node:worker_threads"
import { compatEnv } from "./utils/env"
import { apiRunnerNode, waitForCascade } from "./api-runner"
import {
  closeCaches,
  commitCacheRun,
  mergeCacheRuns,
  openPluginCache,
  quietPluginCacheOpenFailure,
  setCacheRoot,
  setCacheRun,
  startCacheRun,
} from "./cache"
import { releaseCoreUtilsMutexes } from "./compat/core-utils-lmdb"
import { PLUGIN_CACHE_DIR, writeFileIfChanged } from "./cache-layout"
import { startAdapter, type AdapterRun } from "./adapter"
import {
  loadConfigFile,
  normalizeConfig,
  readSitePackageJson,
  reportIgnoredConfig,
  reportUnusedHeaders,
} from "./config"
import { getDataStore, getNode, LogFileDataStore, setDataStore, type DataStore } from "./datastore"
import { createDataBridgePlugin, createProd404Plugin } from "./internal-plugins/data-bridge"
import { createPageCreatorPlugin } from "./internal-plugins/page-creator"
import { reportNotFoundPages } from "./not-found-pages"
import { loadPlugins } from "./plugins/load-plugins"
import { extractAndCompileQueries, type CompiledQueries } from "./query/compile"
import { graphqlForApis } from "./query/graphql-runner"
import { getChangedNodeTypes, store } from "./redux"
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
import { pruneCompletedJobs } from "./actions/job-store"
import { restorePluginStatus, startPluginStatusRun } from "./plugin-status"
import {
  sitePageNodesCreated,
  startSitePageNodes,
  startWorkerSitePageNodes,
  withoutSitePageReads,
  writeSitePageRecord,
} from "./site-page-nodes"
import { checkReplacedPackagesLoaded, registerGatsbyModuleHooks } from "./compat/module-hooks"
import { useRenderer, type RendererDescriptor } from "./renderer"
import { createContentDigest } from "./utils/content-digest"
import { overlayPlainDataInto } from "./utils/plain-data"
import { resolveApiFile, TEMP_MODULE } from "./loader/import-module"
import { siteDirectory } from "./utils/paths"
import { runtimeName } from "./utils/runtime"
import type { NormalizedConfig, Node } from "./types"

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
  /** the adapter of a build, whose cache is restored */
  adapter?: AdapterRun
  /**
   * when the phases of the bootstrap ran ([start, end] in `performance.now()` ms; missing when a
   * phase did not run): for the build's timing breakdown. They follow one another without gaps,
   * from the start of `bootstrap()` to its end.
   */
  phases: Partial<Record<BootstrapPhase, [number, number]>>
}

/** the phases of the bootstrap, in order (see `BootstrapResult.phases`) */
export const BOOTSTRAP_PHASES = [
  /** .env files, gatsby-config, the plugins and onPreInit */
  "config",
  /** cache invalidation, restoring the datastore */
  "cache",
  /** onPluginInit and onPreBootstrap */
  "preBootstrap",
  "schemaCustomization",
  /** sourceNodes with the nodes it creates, and the stale node GC */
  "sourcing",
  "schema",
  /** createPages and createPagesStatefully */
  "createPages",
  "extractQueries",
  "postBootstrap",
] as const

type BootstrapPhase = (typeof BOOTSTRAP_PHASES)[number]

const GOATLY_VERSION = "0.5.0"
const DEFAULT_EXTENSIONS = [".mjs", ".js", ".jsx", ".wasm", ".json", ".tsx", ".ts"]

async function loadEnvFiles(directory: string, command: string) {
  const mode =
    compatEnv("GOATLY_ACTIVE_ENV") ||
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
/**
 * Whether public/ was missing or empty when the run started (main thread): the build state then
 * does not describe what is in public/, whatever is left of it in .cache.
 */
export let publicDirWasMissing = false

const generationFile = (cacheDir: string) => path.join(cacheDir, "data", "nodes-generation")
/** inference results of the persisted nodes (types are only scanned again when they changed) */
const inferenceStateFile = (cacheDir: string) => path.join(cacheDir, "data", "inference-state.v8")
const INFERENCE_STATE_VERSION = 2

function computeCacheKey(directory: string, pluginKeys: string[]): string {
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
    version: GOATLY_VERSION,
    runtime: runtimeName.split(".")[0],
    plugins: pluginKeys,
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
  for (const sub of [...other, "caches", PLUGIN_CACHE_DIR])
    fs.rmSync(path.join(cacheDir, sub), { recursive: true, force: true })
  setCacheRoot(cacheDir)
  // (the run's file was deleted with the cache: the run starts again in a new one)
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
  if (typeof config.datastore === "function") ds = await config.datastore({ cacheDir })
  else if (config.datastore) ds = config.datastore
  else ds = new LogFileDataStore({ cacheDir })
  setDataStore(ds)
  return ds
}

/** Loads gatsby-config, and sets up what it says for the code that runs next (before plugins) */
async function loadSiteConfig(
  directory: string,
  /** query workers: the main thread's resolved renderer (`null`: the built-in one) */
  renderer?: RendererDescriptor | null,
): Promise<NormalizedConfig> {
  const activity = reporter.activityTimer("load gatsby config")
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
  // (also not in the bundler's child process: its output goes to the main process's transports)
  if (config.reporter && isMainThread && !reporter.bridged && reporter.transportSource !== "api")
    reporter.setTransports(config.reporter, "config")
  reportIgnoredConfig(config)
  activity.end()
  return config
}

/** like Gatsby, `develop` serves the site without the path prefix */
const usesPathPrefix = (options: Pick<BootstrapOptions, "command" | "prefixPaths">) =>
  options.command !== "develop" && (!!options.prefixPaths || process.env.PREFIX_PATHS === "true")

async function loadSitePlugins(
  directory: string,
  config: NormalizedConfig,
  options: Pick<BootstrapOptions, "command" | "prefixPaths" | "host" | "port" | "verbose">,
  dirs: { cacheDir: string; publicDir: string },
  disabledPlugins?: string[],
) {
  const { cacheDir, publicDir } = dirs
  const sitePackageJson = readSitePackageJson(directory)
  store.dispatch({
    type: "SET_PROGRAM",
    payload: {
      directory,
      command: options.command,
      sitePackageJson,
      prefixPaths: usesPathPrefix(options),
      host: options.host ?? "localhost",
      port: options.port ?? 8000,
      verbose: !!options.verbose,
      extensions: DEFAULT_EXTENSIONS,
      browserslist: [],
      publicDir,
      cacheDir,
    },
  })

  const activity = reporter.activityTimer("load plugins")
  activity.start()
  const flattenedPlugins = await loadPlugins({
    rootDir: directory,
    plugins: config.plugins,
    // themes add their siteMetadata to it
    siteMetadata: config.siteMetadata,
    internalPluginsBefore: [createDataBridgePlugin(), createProd404Plugin()],
    createPageCreator: (opts) => createPageCreatorPlugin(opts),
    disabledPlugins,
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
}

/**
 * Runs Gatsby's bootstrap sequence:
 * config → plugins → onPreInit → cache → onPluginInit → onPreBootstrap →
 * createSchemaCustomization → sourceNodes → schema (setFieldsOnGraphQLNodeType, createResolvers) →
 * createPages → createPagesStatefully → query extraction → onPostBootstrap.
 */
export async function bootstrap(options: BootstrapOptions): Promise<BootstrapResult> {
  // (each phase runs from the end of the previous one)
  const phases: BootstrapResult["phases"] = {}
  let phaseStart = performance.now()
  const phaseDone = (phase: BootstrapPhase) => {
    const end = performance.now()
    phases[phase] = [phaseStart, end]
    phaseStart = end
  }
  const directory = siteDirectory(options.directory)
  const cacheDir = path.join(directory, ".cache")
  const publicDir = path.join(directory, "public")
  const metaFile = path.join(cacheDir, "goatly-cache.json")
  if (process.cwd() !== directory) process.chdir(directory)
  if (options.verbose) reporter.setVerbose(true)
  reporter.isBuild = options.command === "build"
  // as gatsby-cli, for bootstrap called without the CLI too: plugins read it (e.g.
  // gatsby-source-filesystem watches its files in develop)
  process.env.gatsby_executing_command = options.command
  await loadEnvFiles(directory, options.command)
  registerGatsbyModuleHooks({ build: options.command === "build" })

  setCacheRoot(cacheDir)
  const config = await loadSiteConfig(directory)
  // (before anything reads or writes .cache and public/: an adapter may bring back both)
  const adapter =
    options.command === "build"
      ? await startAdapter(directory, config, usesPathPrefix(options))
      : undefined
  await adapter?.restoreCache()
  if (!adapter && !config.adapter) reportUnusedHeaders(config)

  // like Gatsby: an earlier run's .cache without public/ (e.g. a CI or Docker cache of .cache
  // only) is incomplete and deleted below. Plugins skip work on cache hits whose results are files
  // in public/ (remark sub-plugins writing images and linked files). Unlike Gatsby, an empty
  // public/ counts as missing: a BuildKit cache mount's directory always exists. Checked before
  // plugins, Vite or the build can write to public/.
  const publicDirMissing = isMissingOrEmpty(publicDir)
  publicDirWasMissing = publicDirMissing
  // (before plugins use the cache: plugin caches written by an earlier run)
  const pluginCacheExisted = ["caches", PLUGIN_CACHE_DIR].some((sub) =>
    fs.existsSync(path.join(cacheDir, sub)),
  )
  const cacheIncomplete = publicDirMissing && (pluginCacheExisted || fs.existsSync(metaFile))

  fs.mkdirSync(cacheDir, { recursive: true })
  // gatsby-core-utils mutexes left by an interrupted run (before any plugin runs)
  releaseCoreUtilsMutexes(cacheDir)
  // before any plugin code runs: reverts the plugin cache writes that were never committed, i.e.
  // not made before a node persist that completed (commitCacheRun). This run's writes become
  // permanent with its nodes (persistState).
  const reverted = startCacheRun()
  startPluginStatusRun()

  let activity: ReturnType<typeof reporter.activityTimer>
  await loadSitePlugins(
    directory,
    config,
    options,
    { cacheDir, publicDir },
    adapter?.disabledPlugins,
  )
  // (reported once gatsby-config's reporter transports are set)
  if (reverted) {
    const entries = reverted === 1 ? "entry" : "entries"
    reporter.info(
      `Reverted ${reverted} plugin cache ${entries} written after the last run that saved its nodes`,
    )
  }
  // the options as gatsby-config sets them: not what onPreInit adds (e.g. gatsby-plugin-manifest's
  // digest of the icon file, which would delete the whole cache whenever the icon changes)
  const pluginKeys = store
    .getState()
    .flattenedPlugins.map((p) => `${p.name}@${p.version}:${safeJson(p.pluginOptions)}`)
  await apiRunnerNode("onPreInit", {})
  phaseDone("config")

  // cache invalidation when plugins / config / gatsby-node changed or public/ is missing or empty
  activity = reporter.activityTimer("initialize cache")
  activity.start()
  const cacheKey = computeCacheKey(directory, pluginKeys)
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
  const cacheDeleted = keyChanged || cacheIncomplete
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
  writeFileIfChanged(metaFile, JSON.stringify({ cacheKey, version: GOATLY_VERSION }))
  // Like Gatsby: an empty .cache/fragments on every run. Plugins write the fragments the current
  // data needs (e.g. in onPreExtractQueries); stale ones – from removed plugins, older plugin
  // versions or a previous Gatsby build – would be extracted too (and conflict).
  fs.rmSync(path.join(cacheDir, "fragments"), { recursive: true, force: true })
  fs.mkdirSync(path.join(cacheDir, "fragments"), { recursive: true })
  // (the completed jobs of earlier builds are kept: those whose files are gone are not)
  const prunedJobs = await pruneCompletedJobs()
  if (prunedJobs) reporter.verbose(`Deleted ${prunedJobs} completed job(s) whose files are gone`)
  // setPluginStatus of the last run, like Gatsby's restored redux `status` (gone with the plugin
  // caches above when they were deleted; only with the restored nodes, not for a store without
  // load(), whose plugin caches are kept)
  await restorePluginStatus({ nodesRestored: cacheRestored })
  activity.end()
  phaseDone("cache")

  // Like Gatsby: once the cache is initialized. Before the invalidation above, plugins would read
  // values about to be deleted, and what they write would be deleted with them.
  await apiRunnerNode("onPluginInit", {})
  await apiRunnerNode("onPreBootstrap", {})
  phaseDone("preBootstrap")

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
  phaseDone("schemaCustomization")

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
  phaseDone("sourcing")

  activity = reporter.activityTimer("building schema")
  activity.start()
  await buildSchema()
  activity.end()
  phaseDone("schema")

  let queries: CompiledQueries = {
    pageQueries: new Map(),
    staticQueries: new Map(),
    staticQueriesByFile: new Map(),
    fragments: new Map(),
    queries: new Map(),
    usesGraphqlTypes: false,
    errors: 0,
    problems: [],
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
    phaseDone("createPages")
    reportNotFoundPages()

    activity = reporter.activityTimer("extract queries from components")
    activity.start()
    queries = await extractAndCompileQueries()
    activity.end()
    phaseDone("extractQueries")
  }

  await apiRunnerNode("onPostBootstrap", {})
  checkReplacedPackagesLoaded()
  store.dispatch({ type: "BOOTSTRAP_FINISHED", payload: {} })
  reporter.info(`bootstrap finished - ${runtimeName}`)
  phaseDone("postBootstrap")
  return { queries, cacheRestored, adapter, phases }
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
  /** the plugins the site's adapter disabled in the main thread */
  disabledPlugins?: string[]
}) {
  const directory = path.resolve(options.directory)
  reporter.isBuild = true
  registerGatsbyModuleHooks({ build: true })
  const cacheDir = path.join(directory, ".cache")
  const publicDir = path.join(directory, "public")
  setCacheRoot(cacheDir)
  // (the main thread only starts workers when it could open the plugin cache: a worker that keeps
  // its entries in memory would not see the main thread's – it fails to start instead)
  const pluginCache = openPluginCache()
  if (!pluginCache.shared)
    throw new Error(`query worker: could not open the plugin cache: ${pluginCache.error}`)
  setCacheRun(options.cacheRun)
  const quiet = reporter.silent
  reporter.silent = true
  try {
    const config = await loadSiteConfig(directory, options.renderer)
    await loadSitePlugins(
      directory,
      config,
      { command: "build", prefixPaths: options.prefixPaths },
      { cacheDir, publicDir },
      options.disabledPlugins,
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
 * The bundler's child process (see build/bundle-process.ts): loads the config and the plugins and
 * runs onPluginInit, like a query worker – without the nodes (bundling doesn't read them). The main
 * process ran onCreateWebpackConfig and onCreateBabelConfig and sends their results, the pages and
 * components and the plugin options as bootstrap left them.
 */
export async function bootstrapBundler(options: {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
  /** the main process's resolved renderer (`null`: the built-in one) */
  renderer?: RendererDescriptor | null
  /** the main process's plugin cache run: the child's writes become permanent with it */
  cacheRun?: number
  /** the plugins the site's adapter disabled in the main process */
  disabledPlugins?: string[]
  /** the plain data of the main process's plugin options, by place (see pluginOptionsData) */
  pluginOptions: Array<{ name: string; options: unknown }>
}) {
  const directory = path.resolve(options.directory)
  reporter.isBuild = true
  if (options.verbose) reporter.setVerbose(true)
  registerGatsbyModuleHooks({ build: true })
  const cacheDir = path.join(directory, ".cache")
  const publicDir = path.join(directory, "public")
  setCacheRoot(cacheDir)
  // (when it can't be opened, the main process keeps its entries in memory and warned: the child
  // starts with an empty cache, as after a clean – plugins handle a cold cache anyway)
  quietPluginCacheOpenFailure()
  if (openPluginCache().shared) setCacheRun(options.cacheRun)
  const quiet = reporter.silent
  reporter.silent = true
  try {
    const config = await loadSiteConfig(directory, options.renderer)
    await loadSitePlugins(
      directory,
      config,
      { command: "build", prefixPaths: options.prefixPaths },
      { cacheDir, publicDir },
      options.disabledPlugins,
    )
    // the main process's plugin options as bootstrap left them (e.g. gatsby-plugin-manifest's icon
    // digest) over the child's own, in place – their code stays (see overlayPlainDataInto): before
    // onPluginInit, which may read them, and after it, which may have changed them differently here
    const plugins = store.getState().flattenedPlugins
    const applyMainOptions = () => {
      if (plugins.length !== options.pluginOptions.length) return
      plugins.forEach((plugin, i) => {
        const sent = options.pluginOptions[i]!
        if (sent.name === plugin.name) overlayPlainDataInto(plugin.pluginOptions, sent.options)
      })
    }
    applyMainOptions()
    // (like Gatsby's workers: e.g. gatsby-plugin-sharp sets itself up here)
    await apiRunnerNode("onPluginInit", {})
    applyMainOptions()
  } finally {
    reporter.silent = quiet
  }
}

/**
 * Persists plugin caches and nodes, and makes the run's plugin cache writes permanent with the
 * nodes. `generation`: the marker of a completed build (see `restoredGeneration`), written once the
 * nodes are on disk.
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
