import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { performance } from "node:perf_hooks"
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
import { runViteStageHooks, type ViteStageHooks } from "../vite/config"
import {
  BUILD_STAGES,
  bundleInput,
  pluginOptionsData,
  startBundleProcess,
  type BuildStage,
} from "./bundle-process"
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
  defaultWorkers,
  fixedWorkerCount,
  type RenderPool,
} from "./worker-pool"
import {
  addPageDataStats,
  emptyPageDataStats,
  type PageDataStats,
  type RendererOptions,
  type RenderTask,
} from "./render-worker"
import { hasPendingJobs, waitUntilAllJobsComplete } from "../actions/jobs"
import { getDataStore, nodeTypeOf } from "../datastore"
import {
  commitCacheRun,
  finishCaches,
  getCacheRun,
  openPluginCache,
  persistCaches,
  releaseCaches,
} from "../cache"
import {
  createAdaptivePool,
  createQueryWorkers,
  formatMb,
  mergeRunResults,
  readWorkerNeed,
  WORKER_NEED_FILE,
  type QueryWorkers,
  type WorkerStats,
} from "./query-workers"
import type { QueryRecord, WorkerRenderJob, WorkItem, WorkSpan } from "./query-worker"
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
  DEFAULT_WORKER_NEED_MB,
  followHeapGrowing,
  setHeapGrowing,
  type HeapGrowingFollower,
  heapText,
  planQueryWorkers,
  planRenderWorkersFreed,
} from "../utils/memory"
import type { Page } from "../types"
import {
  guardText,
  pipelinedRenderStart,
  pageDataText,
  pipelineParts,
  SegmentClock,
  workNote,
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

const GENERATOR = "goatly 0.4.0"
const IN_PROCESS_THRESHOLD = 150
const BATCH_SIZE = 32

/**
 * Minimum number of page queries to run them in query workers from the start. Every worker
 * rebuilds the whole data layer (seconds and memory for large sites), so a few dirty queries of an
 * incremental build of a large site run faster in the main thread (overridable for tests) –
 * unless they are slow: see SLOW_QUERIES_MS.
 */
function parallelQueryThreshold(pageCount: number) {
  const configured = Number(process.env.GOATLY_PARALLEL_QUERY_THRESHOLD)
  if (configured > 0) return configured
  return Math.max(500, Math.min(2000, Math.round(pageCount / 4)))
}

/**
 * Fewer page queries than the threshold run in the main thread, until it would work this long
 * (ms) on those not started: these move to query workers. Resolvers that work on a CPU (syntax
 * highlighting with type checking: the 384 queries of a site took 174 s) keep the main thread
 * from serving the bundler's process, too; with 3 workers its queries took 85 s. Workers take
 * about 2 s to start and a heap each, and the time is projected from a sample: 10 s leaves a
 * margin.
 */
const SLOW_QUERIES_MS = 10_000
/** a sample for that projection lasts until the first query that ends this long (ms) after its start */
const QUERY_SAMPLE_MS = 1000
/** the share of a sample the main thread must have worked for queries to be slow, not waiting */
const QUERY_BUSY_SHARE = 0.5
/** a sample that has waited more than that share for this long (ms) ends the sampling */
const QUERY_WAIT_MS = 250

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
  // (the heaps' growth follows the free memory while the build runs: see followHeapGrowing)
  const heapGrowing = followHeapGrowing({
    onChange: (percent, sample) =>
      reporter.verbose(
        `heap growth ${percent}% (${formatMb(sample.availMb)} free, the build uses ${formatMb(sample.ownMb)})`,
      ),
  })
  try {
    return await runBuild(options, heapGrowing)
  } finally {
    heapGrowing.stop()
  }
}

async function runBuild(
  options: BuildOptions,
  heapGrowing: HeapGrowingFollower,
): Promise<BuildResult> {
  const t0 = performance.now()
  const timings: Record<string, number> = {}
  const segments = new SegmentClock(t0)
  /**
   * the page queries, HTML and page-data.json files of the build: the query workers' (busy and CPU
   * time), and the page-data.json files of the main thread's render step, for the breakdown
   */
  const work: {
    query?: WorkSpan
    render?: WorkSpan
    renderPageData?: PageDataStats
    pageData: PageDataStats
  } = { pageData: emptyPageDataStats() }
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
  fs.rmSync(path.join(publicDir, "assets"), { recursive: true, force: true })
  const tBundle = performance.now()
  const bundleActivity = reporter.activityTimer(
    "build JavaScript and HTML renderer (Vite + Rolldown)",
  )
  bundleActivity.start()
  // in a child process (see bundle-process.ts): Vite's and Rolldown's memory goes with it. It
  // loads the site while this process runs the config hooks; its plugins read what bootstrap wrote
  // to the plugin cache (written now, not in up to 2 s)
  persistCaches()
  const bundleProcess = startBundleProcess({
    directory: program.directory,
    prefixPaths: program.prefixPaths,
    verbose: reporter.isVerbose,
    renderer: getRendererDescriptor() ?? null,
    cacheRun: getCacheRun(),
    pluginOptions: pluginOptionsData(),
  })
  const bundlePromise = (async () => {
    const hooks = {} as Record<BuildStage, ViteStageHooks>
    let input
    try {
      for (const stage of BUILD_STAGES) hooks[stage] = await runViteStageHooks(stage)
      input = bundleInput(hooks, staticResults)
    } catch (e) {
      // (a hook failed: the child would wait for its input)
      bundleProcess.kill()
      throw e
    }
    const { ssrOutDir, cssCodeSplit } = await bundleProcess.bundle(input)
    // (built next to page-ssr: a failed build leaves it as it was, and its unchanged files stay as
    // they are. Unless a site's Vite config builds to page-ssr itself)
    const pageSsrDir = path.join(program.cacheDir, "page-ssr")
    if (ssrOutDir && path.resolve(ssrOutDir) !== pageSsrDir) syncDirectory(ssrOutDir, pageSsrDir)
    timings.bundle = performance.now() - tBundle
    bundleActivity.end()
    return cssCodeSplit
  })()
  bundlePromise.catch(() => {})

  // ---- render setup (once the bundles exist) ----------------------------------------------
  const pages = [...state.pages.values()]
  const pagePrefix = program.prefixPaths
    ? `${config.assetPrefix || ""}${config.pathPrefix || ""}`
    : ""
  const base = `${pagePrefix}/`
  const buildState = openBuildState(program.cacheDir)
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
  const prepareRender = (cssCodeSplit: boolean) => {
    const manifest = readManifest(publicDir)
    fs.rmSync(path.join(publicDir, ".vite"), { recursive: true, force: true })
    fs.writeFileSync(
      path.join(publicDir, "chunk-map.json"),
      JSON.stringify(
        new AssetResolver(manifest, program.directory, base, cssCodeSplit).chunkMap(
          getPageComponents(),
        ),
      ),
    )
    const buildHash = hashString(manifestFingerprint(manifest))
    const ssrBundle = path.join(program.cacheDir, "page-ssr", "render-page.mjs")
    // (the parts in turn, and the bundle as bytes: a bundle of megabytes is not decoded or joined.
    // The same hash as hashString of the joined text, for a bundle that is valid UTF-8)
    const ssrHash = createHash("sha1")
      .update(fs.readFileSync(ssrBundle))
      .update(JSON.stringify(manifest))
      // render options that change the output
      .update(
        JSON.stringify({
          inlinePageData: !!config.inlinePageData,
          inlineCss: !!config.inlineCss,
          cssCodeSplit,
          generatorMeta: config.generatorMeta !== false,
          base,
          pagePrefix,
        }),
      )
      // the renderer and its options (e.g. what its Node hooks do to the SSR bundle's externals)
      .update(getRendererFingerprint())
      .update(GENERATOR)
      .digest("hex")
      .slice(0, 16)
    const rendererDescriptor = getRendererDescriptor()
    const rendererOptions: RendererOptions = {
      ssrBundle,
      buildHash,
      inlinePageData: !!config.inlinePageData,
      inlineCss: !!config.inlineCss,
      publicDir,
      generator: config.generatorMeta !== false && GENERATOR,
      renderer: rendererDescriptor && { descriptor: rendererDescriptor, root: program.directory },
    }
    return { manifest, cssCodeSplit, buildHash, ssrHash, rendererOptions }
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

  /** the results of the queries the main thread ran, until their pages are rendered */
  const results = new Map<string, string>()
  const runPageQuery = async (page: Page) => {
    const query = componentQueries[page.componentPath]
    const deps = new QueryDependencies()
    let data: unknown
    if (query) {
      const res = await runGraphQL(query, { ...page, ...page.context }, page.path, deps, {
        // (only serialized)
        plainObjects: true,
      })
      if (res.errors?.length) {
        reportQueryErrors([
          { pagePath: page.path, message: res.errors.map((e) => e.message).join("\n") },
        ])
      }
      data = res.data
    }
    const resultJson = JSON.stringify({ data, pageContext: page.context })
    const { n, c } = serializeDependencies(deps, nodeTypeOf)
    recordQuery([page.path, hashString(resultJson), n, c])
    return resultJson
  }
  /**
   * Runs page queries in the main thread (small sites / incremental builds), and returns how many
   * ran. With `moveSlow` it stops when those left are slow (see SLOW_QUERIES_MS): the caller
   * moves them to query workers.
   *
   * For that it samples the first queries, 4 at a time: queries take turns at every `await`, and
   * 64 that work on a CPU all end together, with none left to move.
   * A sample counts the time the thread worked. Queries that mostly wait (for a file, an image,
   * the network) gain nothing from workers, and lose from running 4 at a time: then 64 run at a
   * time (a timer sees that, before any query ends), as when the queries left are not slow, and
   * the sampling ends – also for slow queries that come later. (Bun reports no working time:
   * nothing moves there.)
   * The first sample only tells that queries are not slow: it also builds indexes and loads what
   * the resolvers need – which every worker does again, so the queries left must take twice that.
   * (The indexes of another template, built in a later sample, count as time of its queries.)
   */
  const runQueriesHere = async (queryPages: Page[], status: string, moveSlow = false) => {
    await writePendingState()
    const tQueries = performance.now()
    const progress = reporter.createProgress("run page queries", queryPages.length)
    progress.start()
    let next = 0
    let move = false
    let sampling = moveSlow
    let widen!: () => void
    const wide = new Promise<void>((resolve) => (widen = resolve))
    const stopSampling = () => {
      sampling = false
      widen()
    }
    let tSample = tQueries
    let sampled = 0
    let loop = performance.eventLoopUtilization()
    /** the time (ms) the thread worked in the first sample */
    let firstMs: number | undefined
    /** takes a sample when one is due, and returns whether the queries left move */
    const takeSample = () => {
      const now = performance.now()
      if (now - tSample < QUERY_SAMPLE_MS) return false
      const { active, utilization } = performance.eventLoopUtilization(loop)
      const slow =
        utilization >= QUERY_BUSY_SHARE &&
        (active / sampled) * (queryPages.length - next) >=
          Math.max(SLOW_QUERIES_MS, 2 * (firstMs ?? 0))
      if (slow && firstMs === undefined) {
        firstMs = active
        tSample = now
        sampled = 0
        loop = performance.eventLoopUtilization()
        return false
      }
      stopSampling()
      return slow
    }
    // (a thread that waits runs its timers: it need not wait for a query to end)
    const waiting =
      moveSlow &&
      setInterval(() => {
        if (
          sampling &&
          performance.now() - tSample >= QUERY_WAIT_MS &&
          performance.eventLoopUtilization(loop).utilization < QUERY_BUSY_SHARE
        )
          stopSampling()
      }, QUERY_WAIT_MS)
    try {
      await Promise.all(
        Array.from({ length: 64 }, async (_, i) => {
          if (moveSlow && i >= 4) await wide
          while (next < queryPages.length && !move) {
            const page = queryPages[next++]!
            results.set(page.path, await runPageQuery(page))
            progress.tick()
            // (queries resolve without a turn of the event loop: no timer fires while they run,
            // and their results are held until the pages are rendered)
            heapGrowing.check()
            sampled++
            if (sampling) move = takeSample()
          }
          // (the runners that wait end, too)
          widen()
        }),
      )
    } finally {
      if (waiting) clearInterval(waiting)
    }
    progress.total = next
    progress.setStatus(
      next < queryPages.length ? `${queryPages.length - next} slow queries left` : status,
    )
    progress.end()
    timings.pageQueries = (timings.pageQueries ?? 0) + performance.now() - tQueries
    segments.until("pageQueries")
    panicOnQueryErrors()
    return next
  }

  // GOATLY_WORKERS=<n>: exactly n workers (as many as fit), fixed at the start; else the
  // adaptive pool starts up to `renderWorkers` / GOATLY_RENDER_WORKERS / the cores − 1
  const fixedWorkers = fixedWorkerCount()
  const workersFor = defaultWorkers(config.renderWorkers)
  const workerCount = fixedWorkers ?? workersFor(dirty.length)
  // (2 CPUs, a large build: a worker on each – both, or the main thread as for a smaller build)
  const allOrNone = fixedWorkers === undefined && workerCount > workersFor(0)
  const canParallel =
    workerCount > 1 &&
    config.parallelQueryRunning !== false &&
    process.env.GOATLY_PARALLEL_QUERIES !== "false" &&
    typeof ds.persist === "function" &&
    typeof ds.load === "function"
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
  // A build after public/ was missing or empty renders every page: an interrupted one must not
  // leave the state of the files that were deleted trusted (public/ is not empty any more then).
  if (publicDirWasMissing && previous) markHtmlPending()
  const workersFromStart = canParallel && dirty.length >= parallelQueryThreshold(pages.length)
  // Fewer queries run in the main thread, and those left move to query workers when they are slow
  // (workers that read a shared datastore: they start in about the same time for every site)
  const ranHere = workersFromStart
    ? 0
    : await runQueriesHere(dirty, unchangedQueries, canParallel && !!ds.sharedAcrossThreads)
  /** the pages the main thread queried, and those whose queries have not run */
  const queriedHere = dirty.slice(0, ranHere)
  const toQuery = dirty.slice(ranHere)
  let wantParallel = canParallel && toQuery.length > 0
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
    // (a number of workers that is decided now – a fixed one (GOATLY_WORKERS), with its budgets,
    // both workers on 2 CPUs, or two for queries that moved – is decided by the memory that is
    // free without the garbage of sourcing and of the main thread's queries)
    if (allOrNone || fixedWorkers !== undefined || ranHere) collectGarbage()
  }
  // (the heaps grow by the memory that is free now, after the bootstrap and the queries the main
  // thread ran: see heapGrowingPercent)
  setHeapGrowing()
  // every query worker rebuilds the data layer: only start as many as fit into memory
  const planInputs = {
    wanted: workerCount,
    heapUsedMb: process.memoryUsage().heapUsed / 1048576,
    sharedDatastore: !!ds.sharedAcrossThreads,
    // (what the site's workers needed in the last build, see createAdaptivePool; both workers or
    // none: decided by what they told – see readWorkerNeed)
    learnedNeedMb:
      fixedWorkers === undefined ? readWorkerNeed(program.cacheDir, allOrNone) : undefined,
    pages: toQuery.length,
  }
  const workerPlan = planQueryWorkers(planInputs)
  // the adaptive pool (unless a fixed number is set): the number of workers and their budgets
  // follow the free memory during the run – `workerCount` is the most. The heaps of its workers
  // are planned when a run of them starts, by the memory that is free then and the pages of that
  // run: this plan counts the garbage of sourcing as memory in use (it is collected by then; both
  // workers or none: already for this plan, see above), and not what the bundler's process and
  // persisting the nodes take until then. (Their share is one among the workers planQueryWorkers
  // counts to fit; the pool counts by seats and can start another number: its budgets replace
  // the planned ones within a moment, and a limit is a ceiling.)
  const adaptive =
    wantParallel && workerCount > 1 && fixedWorkers === undefined
      ? createAdaptivePool(
          workerCount,
          workerPlan,
          process.env,
          program.cacheDir,
          (availableMb, pages = toQuery.length) =>
            planQueryWorkers({ ...planInputs, pages, availableMb }).heap,
        )
      : undefined
  if (adaptive) workerPlan.count = adaptive.initialCount
  // (the adaptive pool says so when its workers start: it counts them and plans their heaps then)
  if (wantParallel && !adaptive)
    reporter.verbose(`query workers: ${workerPlan.count}, ${heapText(workerPlan.heap)}`)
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
  // (… by what workers told, when they told more than a first build assumes: that stays the
  // measure until workers run again and the file is written anew)
  if (wantParallel && adaptive && allOrNone && workerPlan.count < workerCount)
    reporter.verbose(
      `not enough memory for ${workerCount} query workers${
        planInputs.sharedDatastore && workerPlan.perWorkerMb > DEFAULT_WORKER_NEED_MB
          ? ` (about ${workerPlan.perWorkerMb} MB each, as workers of an earlier build told: .cache/${WORKER_NEED_FILE})`
          : ""
      } – running the page queries in the main thread`,
    )
  // (a single worker of the adaptive pool is for a build too large for the main thread's memory:
  // it runs queries that moved for their time no faster)
  const parallel = wantParallel && workerPlan.count >= (adaptive && !allOrNone && !ranHere ? 1 : 2)
  if (wantParallel && !parallel) adaptive?.close()
  if (ranHere && wantParallel && !parallel)
    reporter.verbose("no query workers for the slow queries – running them in the main thread")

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
  // Query workers render as soon as their queries ran – and they only run with dirty pages: the
  // state is written in the end anyway. Marked before the nodes are persisted and the query
  // workers start.
  if (parallel) markHtmlPending()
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
          ? `${workersNow} workers, ${Math.min(queried, toQuery.length)}/${toQuery.length} queries`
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
          cssCodeSplit: s.cssCodeSplit,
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
      const items: WorkItem[] = toQuery.map((page) => ({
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
      /**
       * builds the items in query workers (`withSitePages`: their nodes include SitePage nodes;
       * `queries`: the pages among them whose queries the workers run)
       */
      const runWorkers = async (work: WorkItem[], withSitePages: boolean, queries: number) => {
        // (as many as fit into the memory that is free now – the main thread's garbage is
        // collected –, at least one; 2 CPUs: both, as the build decided, on its first run)
        const planned = adaptive?.startPlan(
          allOrNone && !startedWorkers ? workerPlan.count : 1,
          queries,
        )
        const count = planned?.count ?? workerPlan.count
        // (… and their heaps by the same memory, for the pages of this run; a fixed pool keeps
        // the plan of the build's start)
        const heap = planned?.heap ?? workerPlan.heap
        if (planned) {
          reporter.verbose(`query workers: ${count}, ${heapText(heap)}`)
          reporter.verbose(planned.text)
          workersNow = count
          progress.setStatus(liveStatus())
        }
        let started: QueryWorkers | undefined
        let result: Awaited<ReturnType<QueryWorkers["run"]>>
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
              heap,
              minFreeMb: workerPlan.perWorkerMb,
              adaptive: adaptive?.pool,
            },
          ))
          // (while the workers load the nodes: before the first query is recorded)
          void writePendingState()
          startedWorkers ||= queryWorkers.size
          result = await queryWorkers.run(
            work,
            renderJob,
            {
              onQueried: (n) => {
                queried += n
                workersNow = queryWorkers.size
                progress.setStatus(liveStatus())
              },
              onRendered: (n) => progress.tick(n),
            },
            // (made by the main thread, see createDirectoriesAhead: like outputDirs, none for pages
            // whose files probably exist – a cached result was read from their page-data.json)
            {
              outputDirs: {
                root: publicDir,
                of: (item) =>
                  item.resultHash !== undefined || filesExist(item.page.path)
                    ? undefined
                    : [
                        path.dirname(generateHtmlPath(publicDir, item.page.path)),
                        path.dirname(generatePageDataPath(publicDir, item.page.path)),
                      ],
              },
            },
          )
        } finally {
          await started?.close()
        }
        return result
      }
      let res = await runWorkers(items, sitePageNodes, toQuery.length)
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
        // (… and these workers start with the main thread's garbage collected, too)
        collectGarbage()
        res = mergeRunResults(res, await runWorkers(res.deferred, true, rebuilt))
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
      progress.total = pages.length - leftovers.length - deferredItems.length - queriedHere.length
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
      segments.until("render", undefined, renderStart && toLocal(renderStart))
      work.query = workerTimings.query
      work.render = workerTimings.render
      work.renderPageData = workerTimings.pageData
      addPageDataStats(work.pageData, workerTimings.pageData)
      timings.queryWorkers = workerTimings.ready - start
      timings.pageQueries =
        (timings.pageQueries ?? 0) +
        Math.max(0, workerTimings.query.end - workerTimings.query.start)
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
  if (!parallel || leftovers.length || queriedHere.length) {
    // ---- render in the main thread (small sites / incremental builds) --------------------------
    // (or the pages query workers left, and those the main thread queried before them; with the
    // queries that could not run in workers)
    const queryPages = parallel
      ? leftovers
          .filter((item) => item.resultHash === undefined && !queriedLater.has(item.page.path))
          .map((item) => item.page)
      : toQuery
    const renderPages = parallel ? [...leftovers.map((item) => item.page), ...queriedHere] : pages
    if (queryPages.length) await runQueriesHere(queryPages, parallel ? "" : unchangedQueries)
    if (!parallel) {
      setup = prepareRender(await bundlePromise)
      segments.until("bundle")
    }

    const tRender = performance.now()
    const renderProgress = reporter.createProgress(
      "build static HTML for pages",
      renderPages.length,
    )
    renderProgress.start()
    const assets = new AssetResolver(setup.manifest, program.directory, base, setup.cssCodeSplit)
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
      // left – none could start any more – are rendered here, in the main thread). When more
      // would fit without what this thread still holds of sourcing and of its queries, it gives
      // that back first, as before query workers start: the caches rendering doesn't read (slim
      // nodes, decoded nodes, plugin cache values – read again if needed) and its garbage. The
      // views, indexes and results the query engine built stay: a query that runs again (in
      // onPostBuild, or for a page whose page data is missing) takes longer to build them anew
      // than their memory gains (measured: 34 MB, for 0.4–3.6 s of a 17 s build)
      const renderWorkers = fixedWorkers ?? workersFor(outdated.length)
      const renderPlan =
        outdated.length < IN_PROCESS_THRESHOLD || renderWorkers === 1 || parallel
          ? undefined
          : planRenderWorkersFreed(
              {
                wanted: renderWorkers,
                batches: Math.ceil(outdated.length / BATCH_SIZE),
                pages: outdated.length,
              },
              () => {
                reporter.verbose(
                  "render workers: more fit without what the main thread holds – releasing its caches and garbage",
                )
                clearSlimNodes()
                ds.trimCache?.()
                releaseCaches()
                collectGarbage()
              },
            )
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
    }
    renderProgress.setStatus(
      [status, skippedHere && `${skippedHere} unchanged`, pageDataText(pageDataStats)]
        .filter(Boolean)
        .join(", "),
    )
    renderProgress.end()
    timings.render = (parallel ? timings.render! : 0) + performance.now() - tRender
    segments.until("render")
    // (the HTML's own time is not measured here: in the main thread and render workers)
    addPageDataStats(work.pageData, pageDataStats)
    panicOnQueryErrors()
  }
  // (with query workers: in the main thread only the page-data.json files are measured – its
  // render step's line says that)
  const note = work.query || work.render ? workNote(work) : ""
  if (note) segments.note("queriesAndRender", note)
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
  // Plugins read the client's files from webpack's stats in onPostBuild (gatsby-plugin-offline,
  // gatsby-plugin-netlify): written for it only, and removed after it, since goatly doesn't use
  // webpack (see `webpackStats`)
  const statsFile = path.join(publicDir, "webpack.stats.json")
  const assets = new AssetResolver(setup.manifest, program.directory, base, setup.cssCodeSplit)
  fs.writeFileSync(statsFile, JSON.stringify(assets.webpackStats(getPageComponents())))
  try {
    await apiRunnerNode("onPostBuild", { graphql: graphqlForApis })
    await waitUntilAllJobsComplete()
  } finally {
    fs.rmSync(statsFile, { force: true })
  }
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

/** each query text once, and each component's index in them */
function indexQueries(componentQueries: Record<string, string>) {
  const queryTexts: string[] = []
  const indexes = new Map<string, number>()
  const components: Record<string, number> = {}
  for (const [componentPath, query] of Object.entries(componentQueries)) {
    let index = indexes.get(query)
    if (index === undefined) indexes.set(query, (index = queryTexts.push(query) - 1))
    components[componentPath] = index
  }
  return { queryTexts, components }
}
