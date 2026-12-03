import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { performance } from "node:perf_hooks"
import { build as viteBuild } from "vite"
import {
  BOOTSTRAP_PHASES,
  bootstrap,
  datastoreRestored,
  persistState,
  publicDirWasMissing,
  restoredGeneration,
} from "../bootstrap"
import { apiRunnerNode } from "../api-runner"
import { graphqlForApis, runGraphQL } from "../query/graphql-runner"
import { getNodeChangeCount, store, takeNodeChanges } from "../redux"
import { reporter } from "../reporter"
import type { ReporterTransport } from "../reporter-transports"
import { createViteConfig } from "../vite/config"
import { computeMatchPaths, getPageComponents } from "../vite/plugin"
import { notFoundPagesManifest } from "../not-found-pages"
import { generateHtmlPath, generatePageDataPath } from "../utils/paths"
import { AssetResolver, manifestFingerprint, readManifest } from "./assets"
import { createDirectoryMaker, outputDirs } from "./output-dirs"
import { ioThreads } from "./page-files"
import { logicalCpus } from "../utils/cpus"
import {
  createInProcessPool,
  createWorkerPool,
  defaultWorkerCount,
  fixedWorkerCount,
  type RenderPool,
} from "./worker-pool"
import {
  addPageDataStats,
  emptyPageDataStats,
  type RendererOptions,
  type RenderTask,
} from "./render-worker"
import { hasPendingJobs, waitUntilAllJobsComplete } from "../actions/jobs"
import { getDataStore, nodeTypeOf } from "../datastore"
import { commitCacheRun, finishCaches, getCacheRun, openPluginCache, releaseCaches } from "../cache"
import {
  createAdaptivePool,
  createQueryWorkers,
  mergeRunResults,
  type QueryWorkers,
  type WorkerStats,
} from "./query-workers"
import type { QueryRecord, WorkerRenderJob, WorkItem } from "./query-worker"
import { getRendererDescriptor, getRendererFingerprint } from "../renderer"
import {
  applyNodeChanges,
  classifyPages,
  createQueryState,
  currentNodeStates,
  hashString,
  htmlDigest,
  htmlRemovedEachBuild,
  serializeDependencies,
} from "./incremental"
import { openBuildState, type HtmlState } from "./state"
import { syncDirectory, writeFileIfChanged } from "../cache-layout"
import { QueryDependencies } from "../query/dependencies"
import { printSchema } from "../gql"
import { getInferenceMetadata, getSchema } from "../schema"
import { clearQueryEngineCaches, clearSlimNodes } from "../schema/query-engine"
import { runtimeName } from "../utils/runtime"
import {
  collectGarbage,
  configureBuildHeap,
  heapText,
  planQueryWorkers,
  planRenderWorkers,
} from "../utils/memory"
import type { Page } from "../types"
import {
  indexQueries,
  prepareMainThreadWasm,
  prepareWorkerWasm,
  resetWasmMismatches,
  type WasmPageResult,
} from "../wasm-data/host"
import {
  guardText,
  pipelinedRenderStart,
  busyNote,
  htmlSpan,
  pageDataText,
  pipelineParts,
  SegmentClock,
  type BuildSegment,
} from "./timing-breakdown"
import {
  materializedChanges,
  readSitePageNodes,
  sitePageNodesCreated,
  sitePageNodesDependedOn,
  sitePageNodesWereRead,
} from "../site-page-nodes"

export interface BuildOptions {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
  /** reporter transports (overrides `reporter` in gatsby-config) */
  reporter?: ReporterTransport | ReporterTransport[]
}

export interface BuildResult {
  pages: number
  /** page queries that ran (the others were unchanged – incremental query running) */
  queries: number
  rendered: number
  skipped: number
  parallelQueries: boolean
  timings: Record<string, number>
  /**
   * wall-clock ms of the predefined build segments: they cover `timings.total`, and add up to it
   * except for HTML rendering alongside the page queries in the query workers (both count it)
   */
  breakdown: Record<BuildSegment, number>
}

type RenderError = { pagePath: string; message: string; stack?: string }

const GENERATOR = "goatly 0.1.2"
const IN_PROCESS_THRESHOLD = 150
const BATCH_SIZE = 32

/**
 * Minimum number of page queries to run them in query workers. Every worker rebuilds the whole
 * data layer (seconds and memory for large sites), so a few dirty queries of an incremental build
 * of a large site run faster in the main thread (overridable for tests).
 */
function parallelQueryThreshold(pageCount: number) {
  const configured = Number(process.env.GOATLY_PARALLEL_QUERY_THRESHOLD)
  if (configured > 0) return configured
  return Math.max(500, Math.min(2000, Math.round(pageCount / 4)))
}

/** e.g. "3 workers", "2–5 workers, 1 stopped for memory" (the adaptive pool) */
function workersText(started: number, w: WorkerStats): string {
  const range = w.min === w.peak ? `${started}` : `${w.min}–${w.peak}`
  const stopped = w.shed ? `, ${w.shed} stopped for memory` : ""
  return `${range} workers${stopped}`
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i]!, i)
    }
  })
  await Promise.all(runners)
  return results
}

async function writeJson(file: string, value: unknown) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await fs.promises.writeFile(file, JSON.stringify(value))
}

/**
 * `gatsby build`: bootstrap → static queries → (Vite client + SSR builds ‖ page queries) →
 * HTML + page-data rendering in worker threads → onPostBuild.
 *
 * Large sites use parallel query running: worker threads load the datastore (e.g. the logfile store's
 * file), run the page queries while the main thread bundles
 * and then render their pages.
 */
export async function build(options: BuildOptions): Promise<BuildResult> {
  const t0 = performance.now()
  const timings: Record<string, number> = {}
  const segments = new SegmentClock(t0)
  /** page-data.json files written in the build (query workers and the main thread) */
  const pageDataTotal = emptyPageDataStats()
  process.env.NODE_ENV = "production"
  // (the CLI did this before anything used the thread pool; a caller of build() may still be in time)
  const threads = ioThreads(logicalCpus())
  if (threads) process.env.UV_THREADPOOL_SIZE = String(threads)
  if (options.reporter) reporter.setTransports(options.reporter)
  reporter.isBuild = true
  configureBuildHeap()
  const { phases } = await bootstrap({
    directory: options.directory,
    command: "build",
    prefixPaths: options.prefixPaths,
    verbose: options.verbose,
  })
  timings.bootstrap = performance.now() - t0
  // (the build's setup before the bootstrap counts as its first phase)
  for (const phase of BOOTSTRAP_PHASES) {
    const span = phases[phase]
    if (!span) continue
    segments.until(phase, span[1])
    timings[phase] = span[1] - span[0]
  }
  segments.until("postBootstrap")
  // (the slim nodes of createPages' queries serve the page queries, unless workers run them)
  clearQueryEngineCaches({ keepSlimNodes: true })
  store.getState().nodesTouched.clear()
  const state = store.getState()
  const { program, config } = state
  const publicDir = program.publicDir
  // (app-data.json is written at the end of a completed build: its output is in public/)
  const hadOutput = fs.existsSync(path.join(publicDir, "page-data", "app-data.json"))
  fs.mkdirSync(publicDir, { recursive: true })

  await apiRunnerNode("onPreBuild", { graphql: graphqlForApis })

  // ---- static queries ---------------------------------------------------------------------
  let queryErrors = 0
  const activity = reporter.activityTimer("run static queries")
  activity.start()
  const tStatic = performance.now()
  const staticResults = new Map<string, unknown>()
  const staticQueries = [...state.staticQueryComponents.values()]
  await mapLimit(staticQueries, 16, async (sq) => {
    const result = await runGraphQL(sq.query, {}, `sq--${sq.hash}`)
    if (result.errors?.length) {
      queryErrors++
      reporter.error({
        id: "95313",
        context: {
          sourceMessage: `Error in static query in ${sq.componentPath}:\n${result.errors.map((e) => e.message).join("\n")}`,
        },
      })
    }
    staticResults.set(sq.hash, result.data)
    await writeJson(path.join(publicDir, "page-data", "sq", "d", `${sq.hash}.json`), {
      data: result.data,
    })
  })
  activity.setStatus(`${staticQueries.length} queries`)
  activity.end()
  timings.staticQueries = performance.now() - tStatic
  // (with onPreBuild)
  segments.until("staticQueries")

  // ---- bundling (concurrently with page queries) ------------------------------------------
  // the bundles must be deterministic (incremental HTML builds) – the build hash is derived from the manifest later
  const pluginCtx = {
    command: "build" as const,
    buildHash: "",
    devSSR: false,
    getStaticQueryResult: (hash: string) => staticResults.get(hash),
  }
  fs.rmSync(path.join(publicDir, "assets"), { recursive: true, force: true })
  const tBundle = performance.now()
  const bundleActivity = reporter.activityTimer(
    "build JavaScript and HTML renderer (Vite + Rolldown)",
  )
  bundleActivity.start()
  const bundlePromise = (async () => {
    const [clientConfig, ssrConfig] = await Promise.all([
      createViteConfig({ stage: "build-javascript", ctx: pluginCtx }),
      createViteConfig({ stage: "build-html", ctx: pluginCtx }),
    ])
    await Promise.all([viteBuild(clientConfig), viteBuild(ssrConfig)])
    // (built next to page-ssr: a failed build leaves it as it was, and its unchanged files stay as
    // they are. Unless a site's Vite config builds to page-ssr itself)
    const ssrOutDir = ssrConfig.build?.outDir
    const pageSsrDir = path.join(program.cacheDir, "page-ssr")
    if (ssrOutDir && path.resolve(ssrOutDir) !== pageSsrDir) syncDirectory(ssrOutDir, pageSsrDir)
    timings.bundle = performance.now() - tBundle
    bundleActivity.end()
  })()
  bundlePromise.catch(() => {})

  // ---- render setup (once the bundles exist) ----------------------------------------------
  const pages = [...state.pages.values()]
  const pagePrefix = program.prefixPaths
    ? `${config.assetPrefix || ""}${config.pathPrefix || ""}`
    : ""
  const base = `${pagePrefix}/`
  const buildState = openBuildState(program.cacheDir)
  // (verify mode: the mismatches of this build only – each run of WASM page queries appends)
  resetWasmMismatches(program.cacheDir)
  const previous = buildState.readHtml()
  // Like Gatsby, the HTML state is trusted as the record of the files written: whether they still
  // exist in public/ is not checked (two stats a page). Not when public/ was missing or empty,
  // though (bootstrap deletes .cache/data then, but not always the HTML state).
  const renderedSsrHash = publicDirWasMissing ? undefined : previous?.ssrHash
  /**
   * Which pages' files probably exist (an earlier build wrote them): they are overwritten in place
   * (see writePageFile). None when public/ was missing or empty; without an HTML state, any page's
   * when public/ holds the output of a completed build; else those of the pages the state lists.
   */
  const outputFiles: WorkerRenderJob["outputFiles"] = publicDirWasMissing
    ? "none"
    : previous
      ? "listed"
      : hadOutput
        ? "any"
        : "none"
  const filesExist = (pagePath: string) =>
    outputFiles === "any" || (outputFiles === "listed" && previous?.pages[pagePath] !== undefined)
  const prepareRender = () => {
    const manifest = readManifest(publicDir)
    fs.rmSync(path.join(publicDir, ".vite"), { recursive: true, force: true })
    fs.writeFileSync(
      path.join(publicDir, "chunk-map.json"),
      JSON.stringify(
        new AssetResolver(manifest, program.directory, base).chunkMap(getPageComponents()),
      ),
    )
    const buildHash = hashString(manifestFingerprint(manifest))
    const ssrBundle = path.join(program.cacheDir, "page-ssr", "render-page.mjs")
    const ssrHash = hashString(
      fs.readFileSync(ssrBundle, "utf8") +
        JSON.stringify(manifest) +
        // render options that change the output
        JSON.stringify({
          inlinePageData: !!config.inlinePageData,
          inlineCss: !!config.inlineCss,
          base,
          pagePrefix,
        }) +
        // the renderer and its options (e.g. what its Node hooks do to the SSR bundle's externals)
        getRendererFingerprint() +
        GENERATOR,
    )
    const rendererDescriptor = getRendererDescriptor()
    const rendererOptions: RendererOptions = {
      ssrBundle,
      buildHash,
      inlinePageData: !!config.inlinePageData,
      inlineCss: !!config.inlineCss,
      publicDir,
      generator: GENERATOR,
      renderer: rendererDescriptor && { descriptor: rendererDescriptor, root: program.directory },
    }
    return { manifest, buildHash, ssrHash, rendererOptions }
  }
  type RenderSetup = ReturnType<typeof prepareRender>

  // ---- incremental query running: which page queries have to run? ----------------------------
  const componentQueries: Record<string, string> = {}
  for (const [componentPath, c] of state.components)
    if (c.query) componentQueries[componentPath] = c.query
  const ds = getDataStore()
  const previousQueries =
    process.env.GOATLY_INCREMENTAL_QUERIES === "false" ? null : buildState.readQueries()
  // query results also depend on the public path (pathPrefix/basePath API arguments, e.g. publicURL)
  const schemaHash = hashString(
    `${printSchema(getSchema())}\0${program.prefixPaths ? `${config.assetPrefix ?? ""}|${config.pathPrefix ?? ""}` : ""}`,
  )
  // node digests: the previous build's (when they describe the restored nodes) plus the changes of
  // this run. The changes are taken: nothing else needs them, and they can be 600k entries
  const current = currentNodeStates({
    base:
      previousQueries?.generation !== undefined &&
      datastoreRestored &&
      previousQueries.generation === restoredGeneration
        ? previousQueries
        : null,
    restored: datastoreRestored,
    changes: takeNodeChanges(),
    store: ds,
  })
  const nextQueries = createQueryState(schemaHash, current.states, current.count)
  // nodes changed after this point (resolvers, onPostBuild) are not in these digests
  let changesAtSnapshot = getNodeChangeCount()
  let materializedAtSnapshot = materializedChanges()
  /**
   * Adds the node changes since the digests were taken to them when they are all SitePage nodes
   * created for the pages by their first read (e.g. a query in a worker, gatsby-plugin-sitemap in
   * onPostBuild): no query that ran before read these nodes. False when other nodes changed.
   */
  const takeMaterializedChanges = () => {
    const changes = getNodeChangeCount() - changesAtSnapshot
    if (changes === 0) return true
    if (changes !== materializedChanges() - materializedAtSnapshot) return false
    nextQueries.nodeCount = applyNodeChanges(
      nextQueries.nodes,
      nextQueries.nodeCount ?? Object.keys(nextQueries.nodes).length,
      takeNodeChanges(),
    )
    changesAtSnapshot = getNodeChangeCount()
    materializedAtSnapshot = materializedChanges()
    return true
  }
  const { dirty, clean, queryHashes, reason } = classifyPages({
    pages,
    componentQueries,
    previous: previousQueries,
    nodes: nextQueries.nodes,
    changed: current.changed,
    schemaHash,
  })
  for (const page of clean) nextQueries.pages[page.path] = previousQueries!.pages[page.path]!
  /** page query results recorded in this build (also queries run for a page-data.json that was gone) */
  let queriesRecorded = 0
  const recordQuery = ([pagePath, r, n, c]: QueryRecord) => {
    queriesRecorded++
    nextQueries.pages[pagePath] = { q: queryHashes.get(pagePath)!, r, n, c }
  }
  if (previousQueries && reason) reporter.info(`Running all page queries: ${reason}`)
  const unchangedQueries = clean.length ? `${clean.length} unchanged` : ""

  // GOATLY_WORKERS=<n>: exactly n workers (as many as fit), fixed at the start; else the
  // adaptive pool starts up to `renderWorkers` / GOATLY_RENDER_WORKERS / the cores − 1
  const fixedWorkers = fixedWorkerCount()
  const workerCount = fixedWorkers ?? defaultWorkerCount(config.renderWorkers)
  let wantParallel =
    dirty.length >= parallelQueryThreshold(pages.length) &&
    workerCount > 1 &&
    config.parallelQueryRunning !== false &&
    process.env.GOATLY_PARALLEL_QUERIES !== "false" &&
    typeof ds.persist === "function" &&
    typeof ds.load === "function"
  // resolvers in the workers read what the main thread put into the plugin cache: only when it is
  // in the database (opened here, so the main thread creates it before the workers start). When it
  // could not be opened, its entries are in this thread's memory (that was warned).
  if (wantParallel && !openPluginCache().shared) {
    reporter.verbose(
      "plugin cache not shared between threads – running the page queries in the main thread",
    )
    wantParallel = false
  }
  // (query workers build their own: not kept here meanwhile, nor counted against them – nor what
  // sourcing and createPages left here: decoded nodes and plugin cache values, read again if needed)
  if (wantParallel) {
    clearSlimNodes()
    ds.trimCache?.()
    releaseCaches()
  }
  // every query worker rebuilds the data layer: only start as many as fit into memory
  const workerPlan = planQueryWorkers({
    wanted: workerCount,
    heapUsedMb: process.memoryUsage().heapUsed / 1048576,
    sharedDatastore: !!ds.sharedAcrossThreads,
  })
  // the adaptive pool (unless a fixed number is set): the number of workers and their budgets
  // follow the free memory during the run – `workerCount` is the most
  const adaptive =
    wantParallel && workerCount > 1 && fixedWorkers === undefined
      ? createAdaptivePool(workerCount, workerPlan)
      : undefined
  if (adaptive) workerPlan.count = adaptive.initialCount
  if (wantParallel)
    reporter.verbose(`query workers: ${workerPlan.count}, ${heapText(workerPlan.heap)}`)
  if (adaptive) reporter.verbose(adaptive.startText)
  if (wantParallel && !adaptive && workerPlan.count < workerCount) {
    reporter.warn(
      `Not enough memory for ${workerCount} query workers (about ${workerPlan.perWorkerMb} MB each) – using ${
        workerPlan.count >= 2 ? workerPlan.count : "the main thread"
      }.${
        ds.sharedAcrossThreads
          ? ""
          : " A datastore shared between threads (the default logfile store or SQLite) needs less memory."
      }`,
    )
  }
  const parallel = wantParallel && workerPlan.count >= (adaptive ? 1 : 2)
  if (wantParallel && !parallel) adaptive?.close()

  const nextState: HtmlState = { ssrHash: "", pages: {} }
  // (set by both paths – the main-thread path for leftovers of the parallel one uses its setup)
  let setup!: RenderSetup
  let skipped = 0
  /**
   * pages query workers did not build (no worker could be started any more, or their queries read
   * SitePage nodes the workers didn't have)
   */
  let leftovers: WorkItem[] = []
  /**
   * of those, pages whose query has to run and that no query worker could build: queried when
   * their render batch comes (their results would otherwise be held here all at once until
   * rendering – the memory the workers may just have run out of)
   */
  const queriedLater = new Set<string>()
  let rendered = 0
  let renderErrors: RenderError[] = []
  const reportQueryErrors = (errors: Array<{ pagePath: string; message: string }>) => {
    for (const e of errors.slice(0, 20)) {
      reporter.error({
        id: "85925",
        context: { sourceMessage: `Error running page query for "${e.pagePath}":\n${e.message}` },
      })
    }
    queryErrors += errors.length
  }
  const panicOnQueryErrors = () => {
    if (queryErrors) reporter.panic(`Failed to run ${queryErrors} queries – see the errors above.`)
  }

  // Before the first page file is written or removed: until the build succeeds the saved state must
  // not describe the output, a failed build would leave newer files behind that the next build
  // trusted. (With every path this build may write: a later successful build cleans up after it.)
  // Marked when output is about to change, not up front: a build that writes no page leaves the
  // state as it is, and can keep it as it is in the end (see `keepState` below).
  let htmlPending = false
  const markHtmlPending = () => {
    if (htmlPending) return
    htmlPending = true
    buildState.markHtmlPending(
      previous,
      pages.map((p) => p.path),
    )
  }
  // Query workers render as soon as their queries ran – and they only run with dirty pages, at
  // least `parallelQueryThreshold` of them: the state is written in the end anyway. A build after
  // public/ was missing or empty renders every page: an interrupted one must not leave the state of
  // the files that were deleted trusted (public/ is not empty any more then). Both marked before
  // the nodes are persisted and the query workers start.
  if (parallel || (publicDirWasMissing && previous)) markHtmlPending()
  // The pending state, written once before the first page: while query workers start (they write
  // pages once they have the render job, which waits for it), or before the main thread runs
  // queries. It is taken when this is first called, before any query is recorded.
  let pendingWritten: Promise<void> | undefined
  const writePendingState = () => {
    if (pendingWritten) return pendingWritten
    pendingWritten = (async () => {
      // The clean pages only (as classified: no query was recorded yet), with the current node
      // digests: the persisted nodes may already be the ones of this build. Without dirty pages the
      // saved state is still true for every page it lists.
      if (previousQueries && dirty.length)
        await buildState.writeQueries(nextQueries, { pending: true })
    })()
    // (awaited before pages are written: a failure fails the build there)
    pendingWritten.catch(() => {})
    return pendingWritten
  }

  // (the adaptive pool's sampler is closed also when the build fails: on macOS it runs vm_stat)
  if (parallel)
    try {
      // ---- parallel query running: workers query and render (pipelined) ---------------------------
      const tWork = performance.now()
      const progress = reporter.createProgress(
        "run page queries and build static HTML",
        pages.length,
      )
      // (the progress counts written pages: the status shows the queries)
      let queried = 0
      /** the query workers running now (the adaptive pool changes their number) */
      let workersNow = workerPlan.count
      const liveStatus = () =>
        queried
          ? `${workersNow} workers, ${Math.min(queried, dirty.length)}/${dirty.length} queries`
          : `starting ${workersNow} query workers`
      progress.setStatus(liveStatus())
      progress.start()
      // whether the nodes the workers load include SitePage nodes – taken before they are persisted:
      // nodes created meanwhile (a read while bundling, e.g. in onCreateBabelConfig) are not in them
      const sitePageNodes = sitePageNodesCreated()
      // the plugin cache writes so far become permanent with these nodes (later ones, also the
      // workers', are logged under the next run id and committed by the final persistState)
      await commitCacheRun(() => ds.persist!())
      // the workers rebuild the schema from the same nodes: give them the inference results
      const inferenceFile = path.join(program.cacheDir, "data", "inference.v8")
      const inference = getInferenceMetadata()
      if (inference) writeFileIfChanged(inferenceFile, v8.serialize(inference))
      // the workers start with the main thread's bootstrap garbage collected
      collectGarbage()
      const persistMs = performance.now() - tWork
      // each query text once (MDX pages have a component path each, with the same query)
      const { queryTexts, components: workerQueries } = indexQueries(componentQueries)
      const setupPromise = bundlePromise.then(prepareRender)
      // (the workers write pages once they have it: after the pending state)
      const renderJob: Promise<WorkerRenderJob> = setupPromise.then(async (s) => {
        await writePendingState()
        return {
          renderer: s.rendererOptions,
          manifest: s.manifest,
          root: program.directory,
          base,
          pagePrefix,
          publicDir,
          ssrHash: s.ssrHash,
          previousSsrHash: renderedSsrHash ?? null,
          outputFiles,
        }
      })
      // queries first, pages with valid results are only rendered (when their HTML is outdated)
      // (each with its previous HTML digest – not the whole map for every worker)
      const items: WorkItem[] = dirty.map((page) => ({
        page,
        previous: previous?.pages[page.path],
      }))
      for (const page of clean)
        items.push({
          page,
          resultHash: nextQueries.pages[page.path]!.r,
          previous: previous?.pages[page.path],
        })
      let startedWorkers = 0
      /** builds the items in query workers (`withSitePages`: their nodes include SitePage nodes) */
      const runWorkers = async (work: WorkItem[], withSitePages: boolean) => {
        // the WASM data side for the pages to query (its store, of the nodes persisted for this
        // run, is built while the workers start)
        const wasm = await prepareWorkerWasm({
          ds,
          schema: getSchema(),
          queryTexts,
          componentQueries: workerQueries,
          components: work.flatMap((item) =>
            item.resultHash === undefined ? [item.page.componentPath] : [],
          ),
          cacheDir: program.cacheDir,
        })
        // what a worker needs: less when every query of the run goes to WASM (the nodes are in its
        // shared store, not in the workers' heaps) – a run that starts more workers then
        const queriesInWasm = () =>
          !!wasm &&
          !!ds.sharedAcrossThreads &&
          work.every(
            (item) => item.resultHash !== undefined || wasm.covers(item.page.componentPath),
          )
        const inWasm = queriesInWasm()
        // the count by the JS path's need (a later run: as many as the memory free now allows – at
        // least one)
        adaptive?.queriesInWasm(false)
        const jsCount = adaptive && startedWorkers ? adaptive.countNow() : workerPlan.count
        // in WASM as many as fit by its need – before the store took the plans (see build below)
        adaptive?.queriesInWasm(inWasm)
        const count =
          adaptive && inWasm ? Math.max(jsCount, adaptive.countNow(!!startedWorkers)) : jsCount
        if (count > jsCount)
          reporter.verbose(
            `query workers: the page queries run in WASM – ${count} to start (of at most ${workerCount})`,
          )
        let started: QueryWorkers | undefined
        let result: Awaited<ReturnType<QueryWorkers["run"]>>
        // (the host's segment files and shared memory are closed also when starting the workers fails)
        try {
          const queryWorkers: QueryWorkers = (started = createQueryWorkers(
            count,
            {
              directory: program.directory,
              prefixPaths: program.prefixPaths,
              queryTexts,
              componentQueries: workerQueries,
              inferenceFile: inference ? inferenceFile : undefined,
              renderer: getRendererDescriptor() ?? null,
              sitePageNodes: withSitePages,
              // (the current run: a second pass logs under the run its persist started)
              cacheRun: getCacheRun(),
            },
            {
              heap: workerPlan.heap,
              minFreeMb: workerPlan.perWorkerMb,
              adaptive: adaptive?.pool,
              wasm: wasm && {
                options: () => wasm.workerOptions(),
                stop: (o) => wasm.stopWorker(o),
                exited: (o) => wasm.workerExited(o),
              },
            },
          ))
          // (while the workers load the nodes: before the first query is recorded)
          void writePendingState()
          // (synchronous: the workers get their first pages once it is sealed – the store may take
          // fewer queries than were lowered: then workers need what they need in JS, and those
          // started for WASM's need beyond the JS path's count stop before they get pages; so does
          // the need when the data side is given up during the run)
          wasm?.build()
          const stillInWasm = queriesInWasm()
          adaptive?.queriesInWasm(stillInWasm)
          if (!stillInWasm && count > jsCount) {
            queryWorkers.trim(jsCount)
            reporter.verbose(
              `query workers: the store took fewer page queries than were lowered – ${queryWorkers.size} to start`,
            )
          }
          wasm?.onGiveUp(() => adaptive?.queriesInWasm(false))
          startedWorkers ||= queryWorkers.size
          result = await queryWorkers.run(work, renderJob, {
            onQueried: (n) => {
              queried += n
              workersNow = queryWorkers.size
              progress.setStatus(liveStatus())
            },
            onRendered: (n) => progress.tick(n),
          })
        } finally {
          await started?.close()
          wasm?.close()
        }
        // (its line in the log; verify mode: the mismatches)
        wasm?.finish()
        return result
      }
      let res = await runWorkers(items, sitePageNodes)
      // SitePage nodes read in a worker: created now (and up front by the next build)
      if (res.sitePagesRead || res.deferred.length)
        readSitePageNodes("a page query in a query worker")
      // the pages the workers left because their queries read SitePage nodes the workers didn't have:
      // built again with the nodes – in workers when there are many, else in the main thread (below)
      const rebuilt = res.deferred.length
      const again = rebuilt >= parallelQueryThreshold(pages.length)
      if (rebuilt)
        reporter.info(
          `Building ${rebuilt} page(s) ${again ? "again in query workers" : "in the main thread"}: their queries read SitePage nodes, which the query workers did not have. The next build creates them up front.`,
        )
      if (again) {
        // (the first pass's plugin cache writes become permanent with these nodes, as above)
        await commitCacheRun(() => ds.persist!())
        res = mergeRunResults(res, await runWorkers(res.deferred, true))
      }
      adaptive?.close()
      setup = await setupPromise
      reportQueryErrors(res.queryErrors)
      for (const q of res.queries) recordQuery(q)
      const queriesRun = res.queries.length
      const workerTimings = res.timings
      Object.assign(nextState.pages, res.render.digests)
      skipped = res.render.skipped
      rendered = res.render.rendered
      renderErrors = res.render.errors
      leftovers = res.unfinished
      const deferredItems = res.deferred
      // (the pages left to the main thread are counted there)
      progress.total = pages.length - leftovers.length - deferredItems.length
      progress.setStatus(
        [
          workersText(startedWorkers, res.workers),
          `${queriesRun} queries`,
          skipped && `${skipped} unchanged`,
          res.recovered && `${res.recovered} out of memory`,
          guardText(workerTimings.guard),
          again && `${rebuilt} again with SitePage nodes`,
          leftovers.length + deferredItems.length &&
            `${leftovers.length + deferredItems.length} left to the main thread`,
        ]
          .filter(Boolean)
          .join(", "),
      )
      const stepEnd = performance.timeOrigin + performance.now()
      progress.end()
      // the parts of the step: worker start-up, page queries, HTML
      const start = performance.timeOrigin + tWork
      reporter.activityParts(
        progress,
        pipelineParts({
          start,
          end: stepEnd,
          persistMs,
          workers: startedWorkers,
          timings: workerTimings,
          queries: queriesRun,
          rendered,
          skipped,
        }),
      )
      timings.queriesAndRender = performance.now() - tWork
      // the pipelined step: worker start-up, queries, waiting for the bundles once all queries
      // ran, and the rendering, which began as soon as the bundles existed (alongside the queries)
      const toLocal = (epochMs: number) => epochMs - performance.timeOrigin
      const queriesDone = Math.max(workerTimings.ready, workerTimings.query.end)
      // (with persisting the data for the workers)
      segments.until("queryWorkers", toLocal(workerTimings.ready))
      segments.until("pageQueries", toLocal(queriesDone))
      if (workerTimings.renderJob) segments.until("bundle", toLocal(workerTimings.renderJob))
      const renderStart = pipelinedRenderStart(workerTimings)
      const renderEnd = performance.now()
      segments.until("render", renderEnd, renderStart && toLocal(renderStart))
      const { query, render, pageData } = workerTimings
      if (pageData?.files && renderStart !== undefined && render.ms > 0) {
        // (its share of the workers' rendering time, of the time rendering took)
        const from = toLocal(renderStart)
        const share = Math.min(1, pageData.ms / render.ms)
        segments.share("render", "pageData", share * (renderEnd - from), from, renderEnd)
      }
      addPageDataStats(pageDataTotal, pageData)
      if (query.ms > 0) segments.note("pageQueries", busyNote(query.ms, query.cpuMs))
      if (render.ms > 0) {
        const html = htmlSpan(render, pageData)
        segments.note("render", busyNote(html.ms, html.cpuMs))
      }
      timings.queryWorkers = workerTimings.ready - start
      timings.pageQueries = Math.max(0, workerTimings.query.end - workerTimings.query.start)
      timings.render = Math.max(0, workerTimings.render.end - workerTimings.render.start)
      panicOnQueryErrors()
      if (leftovers.length)
        reporter.warn(
          `Building ${leftovers.length} page(s) in the main thread: no query worker could be started any more.`,
        )
      for (const item of leftovers)
        if (item.resultHash === undefined) queriedLater.add(item.page.path)
      leftovers = [...leftovers, ...deferredItems]
    } finally {
      adaptive?.close()
    }
  if (!parallel || leftovers.length) {
    // ---- queries in the main thread (small sites / incremental builds), then render ------------
    // (or the pages query workers left)
    await writePendingState()
    const queryPages = parallel
      ? leftovers
          .filter((item) => item.resultHash === undefined && !queriedLater.has(item.page.path))
          .map((item) => item.page)
      : dirty
    const renderPages = parallel ? leftovers.map((item) => item.page) : pages
    const tQueries = performance.now()
    const progress = reporter.createProgress("run page queries", queryPages.length)
    progress.start()
    const results = new Map<string, string>()
    // the WASM data side (wasm-data/host.ts): the pages whose queries it runs, a batch per call,
    // before the others run in JS (its store holds the nodes as they are now)
    const wasm = await prepareMainThreadWasm({
      ds,
      schema: getSchema(),
      componentQueries,
      components: [
        ...queryPages.map((page) => page.componentPath),
        ...renderPages.flatMap((page) => (queriedLater.has(page.path) ? [page.componentPath] : [])),
      ],
      cacheDir: program.cacheDir,
    })
    const wasmResults = wasm?.run(queryPages) ?? new Map<string, WasmPageResult>()
    /** the pages WASM ran (or fell back on) above */
    const triedInWasm = wasm && new Set(queryPages.map((page) => page.path))
    const runPageQuery = async (page: Page) => {
      const query = componentQueries[page.componentPath]
      // (a page queried later, or whose cached result is gone: a batch of its own)
      let wasmResult = wasmResults.get(page.path)
      if (wasmResult) wasmResults.delete(page.path)
      else if (wasm && query && !triedInWasm!.has(page.path))
        wasmResult = wasm.run([page]).get(page.path)
      if (wasmResult && wasm!.mode !== "verify") {
        recordQuery([page.path, hashString(wasmResult.resultJson), wasmResult.n, wasmResult.c])
        return wasmResult.resultJson
      }
      const deps = new QueryDependencies()
      let data: unknown
      let errors = 0
      if (query) {
        const res = await runGraphQL(query, { ...page, ...page.context }, page.path, deps, {
          // (only serialized)
          plainObjects: true,
        })
        if (res.errors?.length) {
          errors = res.errors.length
          reportQueryErrors([
            { pagePath: page.path, message: res.errors.map((e) => e.message).join("\n") },
          ])
        }
        data = res.data
      }
      const resultJson = JSON.stringify({ data, pageContext: page.context })
      const { n, c } = serializeDependencies(deps, nodeTypeOf)
      // (verify mode: the JS result is the one used)
      if (wasmResult) wasm!.compare(page, wasmResult, { resultJson, n, c, errors })
      recordQuery([page.path, hashString(resultJson), n, c])
      return resultJson
    }
    await mapLimit(queryPages, 64, async (page) => {
      results.set(page.path, await runPageQuery(page))
      progress.tick()
    })
    progress.setStatus(parallel ? "" : unchangedQueries)
    progress.end()
    timings.pageQueries = (parallel ? timings.pageQueries! : 0) + performance.now() - tQueries
    segments.until("pageQueries")
    panicOnQueryErrors()
    if (!parallel) {
      await bundlePromise
      setup = prepareRender()
      segments.until("bundle")
    }

    const tRender = performance.now()
    /** threads that rendered the pages (page-data.json: its share of the time, see below) */
    let renderThreads = 1
    const renderProgress = reporter.createProgress(
      "build static HTML for pages",
      renderPages.length,
    )
    renderProgress.start()
    const assets = new AssetResolver(setup.manifest, program.directory, base)
    const outdated: Page[] = []
    let skippedHere = 0
    for (const page of renderPages) {
      if (queriedLater.has(page.path)) {
        outdated.push(page)
        continue
      }
      const digest = htmlDigest(page, nextQueries.pages[page.path]!.r)
      nextState.pages[page.path] = digest
      // (a file deleted from public/ by hand is not restored until its page changes, see above)
      if (
        renderedSsrHash === setup.ssrHash &&
        previous?.pages[page.path] === digest &&
        !htmlRemovedEachBuild(page.path)
      ) {
        skipped++
        skippedHere++
        continue
      }
      outdated.push(page)
    }
    // (unchanged pages are not part of the progress: they would make up a rendering rate)
    renderProgress.total = outdated.length
    // Results of unchanged queries are read from page-data.json by the thread that renders the
    // page: render workers read them in parallel, and they are not copied to them. A page whose
    // result is gone comes back `missing`: its query runs (`rerun`), and it is rendered with it.
    const toTask = async (page: Page, rerun = false): Promise<RenderTask> => {
      let resultJson = results.get(page.path)
      results.delete(page.path)
      if (resultJson === undefined && (rerun || queriedLater.has(page.path))) {
        // (the query runs now, or the cached result is gone)
        resultJson = await runPageQuery(page)
        nextState.pages[page.path] = htmlDigest(page, nextQueries.pages[page.path]!.r)
      }
      const fixed = page.path === "/" ? "index" : page.path.replace(/^\/|\/$/g, "")
      return {
        pagePath: page.path,
        componentChunkName: page.componentChunkName,
        matchPath: page.matchPath,
        resultJson,
        assets: assets.forComponents([page.componentPath]),
        pageDataUrl: `${pagePrefix}/page-data/${fixed}/page-data.json`,
        htmlFile: generateHtmlPath(publicDir, page.path),
        pageDataFile: generatePageDataPath(publicDir, page.path),
        filesExist: filesExist(page.path),
      }
    }
    let status = ""
    const pageDataStats = emptyPageDataStats()
    if (outdated.length) {
      markHtmlPending()
      // render workers: at most one per batch, as many as fit into memory (pages query workers
      // left – none could start any more – are rendered here, in the main thread)
      const renderPlan =
        outdated.length < IN_PROCESS_THRESHOLD || workerCount === 1 || parallel
          ? undefined
          : planRenderWorkers({
              wanted: workerCount,
              batches: Math.ceil(outdated.length / BATCH_SIZE),
            })
      if (renderPlan)
        reporter.verbose(`render workers: ${renderPlan.count}, ${heapText(renderPlan.heap)}`)
      const pool: RenderPool =
        !renderPlan || renderPlan.count < 2
          ? await createInProcessPool(setup.rendererOptions)
          : createWorkerPool(setup.rendererOptions, renderPlan.count, renderPlan.heap)
      const batches: Array<typeof outdated> = []
      for (let i = 0; i < outdated.length; i += BATCH_SIZE)
        batches.push(outdated.slice(i, i + BATCH_SIZE))
      // (the directories of a batch's new pages are created before it is sent: once each, here,
      // instead of two recursive mkdirs per page in the renderer)
      const dirs = createDirectoryMaker(publicDir)
      try {
        await mapLimit(batches, Math.max(4, pool.size * 3), async (batch) => {
          let tasks = await Promise.all(batch.map((page) => toTask(page)))
          while (tasks.length) {
            await dirs.ensure(outputDirs(tasks))
            const res = await pool.render(tasks)
            rendered += res.rendered
            addPageDataStats(pageDataStats, res.pageData)
            renderProgress.tick(res.rendered)
            renderErrors = renderErrors.concat(res.errors)
            // (once: these tasks have their results)
            const missing = new Set(res.missing)
            tasks = missing.size
              ? await Promise.all(
                  batch.filter((p) => missing.has(p.path)).map((p) => toTask(p, true)),
                )
              : []
          }
        })
      } finally {
        await pool.close()
      }
      status = `${pool.size} ${pool.size === 1 ? "thread" : "workers"}`
      renderThreads = pool.size
    }
    renderProgress.setStatus(
      [status, skippedHere && `${skippedHere} unchanged`, pageDataText(pageDataStats)]
        .filter(Boolean)
        .join(", "),
    )
    renderProgress.end()
    timings.render = (parallel ? timings.render! : 0) + performance.now() - tRender
    // (its line in the log; verify mode: the mismatches)
    wasm?.finish()
    const renderEnd = performance.now()
    segments.until("render", renderEnd)
    if (pageDataStats.files) {
      // (the time of the threads that wrote them, spread over the threads that rendered)
      const ms = pageDataStats.ms / renderThreads
      segments.share("render", "pageData", ms, tRender, renderEnd)
      addPageDataStats(pageDataTotal, pageDataStats)
    }
    panicOnQueryErrors()
  }
  if (pageDataTotal.files)
    segments.note("pageData", busyNote(pageDataTotal.ms, pageDataTotal.cpuMs))
  nextState.ssrHash = setup.ssrHash

  if (renderErrors.length) {
    for (const e of renderErrors.slice(0, 10)) {
      reporter.error(
        `Building static HTML failed for path "${e.pagePath}"\n\n${e.stack ?? e.message}`,
      )
    }
    reporter.panic(`Building static HTML failed for ${renderErrors.length} page(s)`)
  }
  // (written before the first page, and before the state of the completed build)
  await writePendingState()
  // remove output of deleted pages – only files no current page writes (e.g. /a/ vs /a), and
  // page-data directories only when empty (nested pages keep theirs)
  if (previous) {
    // (the files of all pages: only when a page is gone)
    let current: Set<string> | undefined
    for (const oldPath of Object.keys(previous.pages)) {
      if (nextState.pages[oldPath]) continue
      if (!current) {
        current = new Set()
        for (const page of pages) {
          current.add(generateHtmlPath(publicDir, page.path))
          current.add(generatePageDataPath(publicDir, page.path))
        }
      }
      const htmlFile = generateHtmlPath(publicDir, oldPath)
      const pageDataFile = generatePageDataPath(publicDir, oldPath)
      markHtmlPending()
      if (!current.has(htmlFile)) fs.rmSync(htmlFile, { force: true })
      if (!current.has(pageDataFile)) {
        fs.rmSync(pageDataFile, { force: true })
        try {
          fs.rmdirSync(path.dirname(pageDataFile))
        } catch {}
      }
    }
  }
  /**
   * Whether the saved state still describes this build but for node digests no page depends on, so
   * it is kept instead of written again: no query ran, no page was rendered or removed, the pages, schema and renderer are the
   * same, and the nodes are the restored ones the saved digests vouch for. Nodes still change in
   * such a build – SiteBuildMetadata's buildTime with every run, a source plugin's sync state –
   * their digests are recorded with `writeNodeChanges` (the partitions they are in): the
   * next build reads exactly the state it would have read, a node changing back to a digest saved
   * before is not mistaken for unchanged.
   */
  const keepState = () => {
    if (htmlPending) return false
    if (!previous || !previousQueries?.generation || !current.changed) return false
    if (dirty.length || queriesRecorded || previousQueries.schemaHash !== schemaHash) return false
    if (rendered || skipped !== pages.length || previous.ssrHash !== setup.ssrHash) return false
    // the restored nodes' digests updated in place (not all nodes compared: the count matched)
    if (current.states !== previousQueries.nodes) return false
    // nodes changed after the digests were taken (e.g. SitePage nodes a query created)
    if (getNodeChangeCount() !== changesAtSnapshot) return false
    // the same pages (all of them are clean and skipped: listed in both states)
    if (
      Object.keys(previousQueries.pages).length !== pages.length ||
      Object.keys(previous.pages).length !== pages.length
    )
      return false
    return (
      !current.changed.nodes.size ||
      buildState.writeNodeChanges(
        { ...nextQueries, generation: previousQueries.generation },
        current.changed.nodes,
      )
    )
  }
  // like Gatsby: the jobs of the page queries (e.g. gatsby-plugin-sharp's images) are done before
  // onPostBuild, whose plugins read public/ (service worker precache lists, compression), and
  // before the state records the queries as done (a build stopped meanwhile would leave images
  // that no later build creates: the queries that create their jobs wouldn't run again)
  if (hasPendingJobs()) {
    const jobs = reporter.activityTimer("Waiting for jobs to finish")
    jobs.start()
    await waitUntilAllJobsComplete()
    jobs.end()
  }

  const stateKept = keepState()
  if (stateKept) reporter.verbose("build state unchanged but for node digests – not written again")
  else buildState.writeHtml(nextState)
  // the node digests belong to the nodes persisted at the end of this build – unless nodes changed
  // after they were taken (then the next build compares all nodes). A kept state keeps the
  // generation it has: the marker written with this build's nodes vouches for it.
  let generation: string | undefined = stateKept
    ? previousQueries!.generation
    : takeMaterializedChanges()
      ? randomUUID()
      : undefined
  if (!stateKept) await buildState.writeQueries({ ...nextQueries, generation })
  writeFileIfChanged(
    path.join(program.cacheDir, "match-paths.json"),
    JSON.stringify(computeMatchPaths()),
  )
  writeFileIfChanged(
    path.join(program.cacheDir, "redirects.json"),
    JSON.stringify(store.getState().redirects),
  )
  writeFileIfChanged(
    path.join(program.cacheDir, "not-found-pages.json"),
    JSON.stringify(notFoundPagesManifest()),
  )
  await writeJson(path.join(publicDir, "page-data", "app-data.json"), {
    webpackCompilationHash: setup.buildHash,
  })

  segments.until("finalize")

  const post = reporter.activityTimer("onPostBuild")
  post.start()
  await apiRunnerNode("onPostBuild", { graphql: graphqlForApis })
  await waitUntilAllJobsComplete()
  post.end()
  segments.until("postBuild")

  if (generation && getNodeChangeCount() !== changesAtSnapshot) {
    // (e.g. gatsby-plugin-sitemap's query of SitePage nodes. Also when the state was kept above:
    // it lacks these nodes – written now, under a generation of its own)
    if (stateKept) generation = randomUUID()
    if (takeMaterializedChanges()) await buildState.writeQueries({ ...nextQueries, generation })
    else {
      generation = undefined
      await buildState.writeQueries(nextQueries)
    }
  }
  // queries that depend on SitePage nodes want them in the next build, also when they don't run
  if (!sitePageNodesWereRead()) sitePageNodesDependedOn(nextQueries.pages)
  await persistState(generation)
  finishCaches()
  const tEnd = performance.now()
  timings.total = tEnd - t0
  segments.until("finalize", tEnd)
  // the success line with the breakdown of its time below it
  reporter.timingBreakdown(
    `Done building ${pages.length} pages in ${(timings.total / 1000).toFixed(2)}s (${runtimeName})`,
    segments.segments(),
    "success",
  )
  return {
    pages: pages.length,
    queries: dirty.length,
    rendered,
    skipped,
    parallelQueries: parallel,
    timings,
    breakdown: segments.totals(),
  }
}
