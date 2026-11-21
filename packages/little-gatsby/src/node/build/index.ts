import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { performance } from "node:perf_hooks"
import { build as viteBuild } from "vite"
import { bootstrap, datastoreRestored, persistState, restoredGeneration } from "../bootstrap"
import { apiRunnerNode } from "../api-runner"
import { graphqlForApis, runGraphQL } from "../query/graphql-runner"
import { getNodeChangeCount, store, takeNodeChanges } from "../redux"
import { reporter } from "../reporter"
import type { ReporterTransport } from "../reporter-transports"
import { createViteConfig } from "../vite/config"
import { computeMatchPaths } from "../vite/plugin"
import { notFoundPagesManifest } from "../not-found-pages"
import { generateHtmlPath, generatePageDataPath } from "../utils/paths"
import { AssetResolver, readManifest } from "./assets"
import {
  createInProcessPool,
  createWorkerPool,
  defaultWorkerCount,
  type RenderPool,
} from "./worker-pool"
import type { RendererOptions, RenderTask } from "./render-worker"
import { waitUntilAllJobsComplete } from "../actions/jobs"
import { getDataStore, nodeTypeOf } from "../datastore"
import { commitCacheRun, getCacheRun, openPluginCache } from "../cache"
import { createQueryWorkers, type QueryWorkers, type QueryWorkersTimings } from "./query-workers"
import type { QueryRecord, WorkerRenderJob, WorkItem } from "./query-worker"
import { getRendererDescriptor, getRendererFingerprint } from "../renderer"
import {
  classifyPages,
  createQueryState,
  currentNodeStates,
  hashString,
  htmlDigest,
  readCachedResult,
  readQueryState,
  serializeDependencies,
  writeQueryState,
} from "./incremental"
import { QueryDependencies } from "../query/dependencies"
import { printSchema } from "../gql"
import { getInferenceMetadata, getSchema } from "../schema"
import { clearQueryEngineCaches } from "../schema/query-engine"
import { runtimeName } from "../utils/runtime"
import {
  collectGarbage,
  configureBuildHeap,
  planQueryWorkers,
  planRenderWorkers,
} from "../utils/memory"
import type { Page } from "../types"
import { pipelineParts, SegmentClock, type BuildSegment } from "./timing-breakdown"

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
  /** wall-clock ms of the predefined build segments (they add up to `timings.total`) */
  breakdown: Record<BuildSegment, number>
}

type RenderError = { pagePath: string; message: string; stack?: string }

const GENERATOR = "little-gatsby 0.1.0"
const IN_PROCESS_THRESHOLD = 150
const BATCH_SIZE = 32

/**
 * Minimum number of page queries to run them in query workers. Every worker rebuilds the whole
 * data layer (seconds and memory for large sites), so a few dirty queries of an incremental build
 * of a large site run faster in the main thread (overridable for tests).
 */
function parallelQueryThreshold(pageCount: number) {
  const configured = Number(process.env.LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD)
  if (configured > 0) return configured
  return Math.max(500, Math.min(2000, Math.round(pageCount / 4)))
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

interface HtmlState {
  ssrHash: string
  pages: Record<string, string>
}

function readHtmlState(file: string): HtmlState | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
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
  process.env.NODE_ENV = "production"
  if (options.reporter) reporter.setTransports(options.reporter)
  reporter.isBuild = true
  configureBuildHeap()
  await bootstrap({
    directory: options.directory,
    command: "build",
    prefixPaths: options.prefixPaths,
    verbose: options.verbose,
  })
  timings.bootstrap = performance.now() - t0
  segments.until("bootstrap")
  clearQueryEngineCaches()
  store.getState().nodesTouched.clear()
  const state = store.getState()
  const { program, config } = state
  const publicDir = program.publicDir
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
  const htmlStateFile = path.join(program.cacheDir, "html-state.json")
  const previous = readHtmlState(htmlStateFile)
  const prepareRender = () => {
    const manifest = readManifest(publicDir)
    fs.rmSync(path.join(publicDir, ".vite"), { recursive: true, force: true })
    const buildHash = hashString(JSON.stringify(manifest))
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
  const queryStateFile = path.join(program.cacheDir, "data", "query-state.json")
  const previousQueries =
    process.env.LITTLE_GATSBY_INCREMENTAL_QUERIES === "false"
      ? null
      : readQueryState(queryStateFile)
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
  const changesAtSnapshot = getNodeChangeCount()
  const { dirty, clean, queryHashes, reason } = classifyPages({
    pages,
    componentQueries,
    previous: previousQueries,
    nodes: nextQueries.nodes,
    changed: current.changed,
    schemaHash,
    publicDir,
  })
  for (const page of clean) nextQueries.pages[page.path] = previousQueries!.pages[page.path]!
  const recordQuery = ([pagePath, r, n, c]: QueryRecord) => {
    nextQueries.pages[pagePath] = { q: queryHashes.get(pagePath)!, r, n, c }
  }
  if (previousQueries && reason) reporter.info(`Running all page queries: ${reason}`)
  const unchangedQueries = clean.length ? `${clean.length} unchanged` : ""

  const workerCount = defaultWorkerCount(config.renderWorkers)
  let wantParallel =
    dirty.length >= parallelQueryThreshold(pages.length) &&
    workerCount > 1 &&
    config.parallelQueryRunning !== false &&
    process.env.LITTLE_GATSBY_PARALLEL_QUERIES !== "false" &&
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
  // every query worker rebuilds the data layer: only start as many as fit into memory
  const workerPlan = planQueryWorkers({
    wanted: workerCount,
    heapUsedMb: process.memoryUsage().heapUsed / 1048576,
    sharedDatastore: !!ds.sharedAcrossThreads,
  })
  if (wantParallel)
    reporter.verbose(
      `query workers: ${workerPlan.count}, heap limit ${workerPlan.heap.limitMb ?? "none"} MB (${workerPlan.heap.source})`,
    )
  if (wantParallel && workerPlan.count < workerCount) {
    reporter.warn(
      `Not enough memory for ${workerCount} query workers (about ${workerPlan.perWorkerMb} MB each) – using ${
        workerPlan.count >= 2 ? workerPlan.count : "the main thread"
      }.${
        ds.sharedAcrossThreads
          ? ""
          : " A datastore shared between threads (the default logfile store, LMDB or SQLite) needs less memory."
      }`,
    )
  }
  const parallel = wantParallel && workerPlan.count >= 2

  const nextState: HtmlState = { ssrHash: "", pages: {} }
  // (set by both paths – the main-thread path for leftovers of the parallel one uses its setup)
  let setup!: RenderSetup
  let skipped = 0
  /** pages query workers did not build (no worker could be started any more) */
  let leftovers: WorkItem[] = []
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

  // From here on pages are written. Until the build succeeds the saved state must not describe the
  // output: a failed build would leave newer files behind that the next build trusted.
  // (with every path this build may write: a later successful build cleans up after it)
  fs.writeFileSync(
    htmlStateFile,
    JSON.stringify({
      ...previous,
      ssrHash: "",
      pages: { ...Object.fromEntries(pages.map((p) => [p.path, ""])), ...previous?.pages },
    }),
  )
  if (previousQueries && dirty.length) {
    // (with the current node digests: the persisted nodes may already be the ones of this build.
    // Without dirty pages the saved state is still true for every page it lists.)
    const pending = { ...nextQueries, pages: { ...previousQueries.pages } }
    for (const page of dirty) delete pending.pages[page.path]
    await writeQueryState(queryStateFile, pending)
  }

  if (parallel) {
    // ---- parallel query running: workers query and render (pipelined) ---------------------------
    const tWork = performance.now()
    const progress = reporter.createProgress("run page queries and build static HTML", pages.length)
    // (the progress counts written pages: the status shows the queries)
    let queried = 0
    const liveStatus = () =>
      queried
        ? `${workerPlan.count} workers, ${Math.min(queried, dirty.length)}/${dirty.length} queries`
        : `starting ${workerPlan.count} query workers`
    progress.setStatus(liveStatus())
    progress.start()
    // the plugin cache writes so far become permanent with these nodes (later ones, also the
    // workers', are logged under the next run id and committed by the final persistState)
    await commitCacheRun(() => ds.persist!())
    // the workers rebuild the schema from the same nodes: give them the inference results
    const inferenceFile = path.join(program.cacheDir, "data", "inference.v8")
    const inference = getInferenceMetadata()
    if (inference) {
      fs.mkdirSync(path.dirname(inferenceFile), { recursive: true })
      fs.writeFileSync(inferenceFile, v8.serialize(inference))
    }
    // the workers start with the main thread's bootstrap garbage collected
    collectGarbage()
    const persistMs = performance.now() - tWork
    // each query text once (MDX pages have a component path each, with the same query)
    const queryTexts: string[] = []
    const queryIndex = new Map<string, number>()
    const workerQueries: Record<string, number> = {}
    for (const [componentPath, query] of Object.entries(componentQueries)) {
      let index = queryIndex.get(query)
      if (index === undefined) queryIndex.set(query, (index = queryTexts.push(query) - 1))
      workerQueries[componentPath] = index
    }
    const queryWorkers: QueryWorkers = createQueryWorkers(
      workerPlan.count,
      {
        directory: program.directory,
        prefixPaths: program.prefixPaths,
        queryTexts,
        componentQueries: workerQueries,
        inferenceFile: inference ? inferenceFile : undefined,
        renderer: getRendererDescriptor() ?? null,
        cacheRun: getCacheRun(),
      },
      { heap: workerPlan.heap, minFreeMb: workerPlan.perWorkerMb },
    )
    const setupPromise = bundlePromise.then(prepareRender)
    const renderJob: Promise<WorkerRenderJob> = setupPromise.then((s) => ({
      renderer: s.rendererOptions,
      manifest: s.manifest,
      root: program.directory,
      base,
      pagePrefix,
      publicDir,
      ssrHash: s.ssrHash,
      previousSsrHash: previous?.ssrHash ?? null,
    }))
    // queries first, pages with valid results are only rendered (when their HTML is outdated)
    // (each with its previous HTML digest – not the whole map for every worker)
    const items: WorkItem[] = dirty.map((page) => ({ page, previous: previous?.pages[page.path] }))
    for (const page of clean)
      items.push({
        page,
        resultHash: nextQueries.pages[page.path]!.r,
        previous: previous?.pages[page.path],
      })
    let workerTimings: QueryWorkersTimings
    let queriesRun: number
    let recovered = 0
    try {
      const res = await queryWorkers.run(items, renderJob, {
        onQueried: (n) => {
          queried += n
          progress.setStatus(liveStatus())
        },
        onRendered: (n) => progress.tick(n),
      })
      setup = await setupPromise
      reportQueryErrors(res.queryErrors)
      for (const q of res.queries) recordQuery(q)
      queriesRun = res.queries.length
      workerTimings = res.timings
      Object.assign(nextState.pages, res.render.digests)
      skipped = res.render.skipped
      rendered = res.render.rendered
      renderErrors = res.render.errors
      leftovers = res.unfinished
      recovered = res.recovered
    } finally {
      await queryWorkers.close()
    }
    progress.setStatus(
      [
        `${queryWorkers.size} workers`,
        `${queriesRun} queries`,
        skipped && `${skipped} unchanged`,
        recovered && `${recovered} out of memory`,
        leftovers.length && `${leftovers.length} left to the main thread`,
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
        workers: queryWorkers.size,
        timings: workerTimings,
        queries: queriesRun,
        rendered,
        skipped,
      }),
    )
    timings.queriesAndRender = performance.now() - tWork
    // the pipelined step on the critical path: worker start-up, queries, waiting for
    // the bundles once all queries ran, then the rest of the rendering
    const toLocal = (epochMs: number) => epochMs - performance.timeOrigin
    const queriesDone = Math.max(workerTimings.ready, workerTimings.query.end)
    // (with persisting the data for the workers)
    segments.until("queryWorkers", toLocal(workerTimings.ready))
    segments.until("pageQueries", toLocal(queriesDone))
    if (workerTimings.renderJob) segments.until("bundle", toLocal(workerTimings.renderJob))
    segments.until("render")
    timings.queryWorkers = workerTimings.ready - start
    timings.pageQueries = Math.max(0, workerTimings.query.end - workerTimings.query.start)
    timings.render = Math.max(0, workerTimings.render.end - workerTimings.render.start)
    panicOnQueryErrors()
    if (leftovers.length)
      reporter.warn(
        `Building ${leftovers.length} page(s) in the main thread: no query worker could be started any more.`,
      )
  }
  if (!parallel || leftovers.length) {
    // ---- queries in the main thread (small sites / incremental builds), then render ------------
    // (or the pages query workers left: no worker could be started any more)
    const queryPages = parallel
      ? leftovers.filter((item) => item.resultHash === undefined).map((item) => item.page)
      : dirty
    const renderPages = parallel ? leftovers.map((item) => item.page) : pages
    const tQueries = performance.now()
    const progress = reporter.createProgress("run page queries", queryPages.length)
    progress.start()
    const results = new Map<string, string>()
    const runPageQuery = async (page: Page) => {
      const query = componentQueries[page.componentPath]
      const deps = new QueryDependencies()
      let data: unknown
      if (query) {
        const res = await runGraphQL(query, { ...page, ...page.context }, page.path, deps)
        if (res.errors?.length)
          reportQueryErrors([
            { pagePath: page.path, message: res.errors.map((e) => e.message).join("\n") },
          ])
        data = res.data
      }
      const resultJson = JSON.stringify({ data, pageContext: page.context })
      const { n, c } = serializeDependencies(deps, nodeTypeOf)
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
    const renderProgress = reporter.createProgress(
      "build static HTML for pages",
      renderPages.length,
    )
    renderProgress.start()
    const assets = new AssetResolver(setup.manifest, program.directory, base)
    const outdated: Page[] = []
    let skippedHere = 0
    for (const page of renderPages) {
      const digest = htmlDigest(page, nextQueries.pages[page.path]!.r)
      nextState.pages[page.path] = digest
      if (
        previous?.ssrHash === setup.ssrHash &&
        previous.pages[page.path] === digest &&
        fs.existsSync(generateHtmlPath(publicDir, page.path)) &&
        fs.existsSync(generatePageDataPath(publicDir, page.path))
      ) {
        skipped++
        skippedHere++
        continue
      }
      outdated.push(page)
    }
    // (unchanged pages are not part of the progress: they would make up a rendering rate)
    renderProgress.total = outdated.length
    // results of unchanged queries are read from page-data.json right before rendering
    const toTask = async (page: Page): Promise<RenderTask> => {
      let resultJson = results.get(page.path) ?? readCachedResult(publicDir, page.path)
      if (resultJson === undefined) {
        // the cached result is gone: run the query after all
        resultJson = await runPageQuery(page)
        nextState.pages[page.path] = htmlDigest(page, nextQueries.pages[page.path]!.r)
      }
      results.delete(page.path)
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
      }
    }
    let status = ""
    if (outdated.length) {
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
        reporter.verbose(
          `render workers: ${renderPlan.count}, heap limit ${renderPlan.heap.limitMb ?? "none"} MB (${renderPlan.heap.source})`,
        )
      const pool: RenderPool =
        !renderPlan || renderPlan.count < 2
          ? await createInProcessPool(setup.rendererOptions)
          : createWorkerPool(setup.rendererOptions, renderPlan.count, renderPlan.heap)
      const batches: Array<typeof outdated> = []
      for (let i = 0; i < outdated.length; i += BATCH_SIZE)
        batches.push(outdated.slice(i, i + BATCH_SIZE))
      try {
        await mapLimit(batches, Math.max(4, pool.size * 3), async (batch) => {
          const res = await pool.render(await Promise.all(batch.map(toTask)))
          rendered += res.rendered
          renderProgress.tick(res.rendered)
          renderErrors = renderErrors.concat(res.errors)
        })
      } finally {
        await pool.close()
      }
      status = `${pool.size} ${pool.size === 1 ? "thread" : "workers"}`
    }
    renderProgress.setStatus(
      `${status}${skippedHere ? `${status ? ", " : ""}${skippedHere} unchanged` : ""}`,
    )
    renderProgress.end()
    timings.render = (parallel ? timings.render! : 0) + performance.now() - tRender
    segments.until("render")
    panicOnQueryErrors()
  }
  nextState.ssrHash = setup.ssrHash

  if (renderErrors.length) {
    for (const e of renderErrors.slice(0, 10)) {
      reporter.error(
        `Building static HTML failed for path "${e.pagePath}"\n\n${e.stack ?? e.message}`,
      )
    }
    reporter.panic(`Building static HTML failed for ${renderErrors.length} page(s)`)
  }

  // remove output of deleted pages – only files no current page writes (e.g. /a/ vs /a), and
  // page-data directories only when empty (nested pages keep theirs)
  if (previous) {
    const current = new Set<string>()
    for (const page of pages) {
      current.add(generateHtmlPath(publicDir, page.path))
      current.add(generatePageDataPath(publicDir, page.path))
    }
    for (const oldPath of Object.keys(previous.pages)) {
      if (nextState.pages[oldPath]) continue
      const htmlFile = generateHtmlPath(publicDir, oldPath)
      const pageDataFile = generatePageDataPath(publicDir, oldPath)
      if (!current.has(htmlFile)) fs.rmSync(htmlFile, { force: true })
      if (!current.has(pageDataFile)) {
        fs.rmSync(pageDataFile, { force: true })
        try {
          fs.rmdirSync(path.dirname(pageDataFile))
        } catch {}
      }
    }
  }
  fs.writeFileSync(htmlStateFile, JSON.stringify(nextState))
  // the node digests belong to the nodes persisted at the end of this build – unless nodes changed
  // after they were taken (then the next build compares all nodes)
  let generation: string | undefined =
    getNodeChangeCount() === changesAtSnapshot ? randomUUID() : undefined
  await writeQueryState(queryStateFile, { ...nextQueries, generation })
  fs.writeFileSync(
    path.join(program.cacheDir, "match-paths.json"),
    JSON.stringify(computeMatchPaths()),
  )
  fs.writeFileSync(
    path.join(program.cacheDir, "redirects.json"),
    JSON.stringify(store.getState().redirects),
  )
  fs.writeFileSync(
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
    generation = undefined
    await writeQueryState(queryStateFile, nextQueries)
  }
  await persistState(generation)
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
