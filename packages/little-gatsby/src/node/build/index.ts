import fs from "node:fs"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { createHash } from "node:crypto"
import { build as viteBuild } from "vite"
import { bootstrap, persistState } from "../bootstrap"
import { apiRunnerNode } from "../api-runner"
import { graphqlForApis, runGraphQL } from "../query/graphql-runner"
import { store } from "../redux"
import { reporter } from "../reporter"
import { createViteConfig } from "../vite/config"
import { computeMatchPaths } from "../vite/plugin"
import { generateHtmlPath, generatePageDataPath } from "../utils/paths"
import { AssetResolver, readManifest } from "./assets"
import { createInProcessPool, createWorkerPool, defaultWorkerCount, type RenderPool } from "./worker-pool"
import type { RenderTask } from "./render-worker"
import { waitUntilAllJobsComplete } from "../actions/jobs"
import type { Page } from "../types"
import { runtimeName } from "../utils/runtime"

export interface BuildOptions {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
  /** keep the process alive (tests) */
  noExit?: boolean
}

export interface BuildResult {
  pages: number
  rendered: number
  skipped: number
  timings: Record<string, number>
}

const GENERATOR = "little-gatsby 0.1.0"
const IN_PROCESS_THRESHOLD = 150
const BATCH_SIZE = 32

function hashString(s: string) {
  return createHash("sha1").update(s).digest("hex").slice(0, 16)
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i]!, i)
    }
  })
  await Promise.all(workers)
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

/**
 * `gatsby build`: bootstrap → static queries → (Vite client + SSR builds ‖ page queries) →
 * HTML + page-data rendering in worker threads → onPostBuild.
 */
export async function build(options: BuildOptions): Promise<BuildResult> {
  const t0 = performance.now()
  const timings: Record<string, number> = {}
  process.env.NODE_ENV = "production"
  reporter.isBuild = true
  await bootstrap({ directory: options.directory, command: "build", prefixPaths: options.prefixPaths, verbose: options.verbose })
  timings.bootstrap = performance.now() - t0
  const state = store.getState()
  const { program, config } = state
  const publicDir = program.publicDir
  fs.mkdirSync(publicDir, { recursive: true })

  await apiRunnerNode("onPreBuild", { graphql: graphqlForApis })

  // ---- static queries -----------------------------------------------------------------
  let activity = reporter.activityTimer("run static queries")
  activity.start()
  const tStatic = performance.now()
  const staticResults = new Map<string, unknown>()
  const staticQueries = [...state.staticQueryComponents.values()]
  let queryErrors = 0
  await mapLimit(staticQueries, 16, async (sq) => {
    const result = await runGraphQL(sq.query, {}, `sq--${sq.hash}`)
    if (result.errors?.length) {
      queryErrors++
      reporter.error({ id: "95313", context: { sourceMessage: `Error in static query in ${sq.componentPath}:\n${result.errors.map((e) => e.message).join("\n")}` } })
    }
    staticResults.set(sq.hash, result.data)
    const file = path.join(publicDir, "page-data", "sq", "d", `${sq.hash}.json`)
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(file, JSON.stringify({ data: result.data }))
  })
  activity.setStatus(`${staticQueries.length} queries`)
  activity.end()
  timings.staticQueries = performance.now() - tStatic

  // ---- bundling (runs concurrently with page queries) ----------------------------------
  const buildHash = hashString(`${Date.now()}`)
  const pluginCtx = {
    command: "build" as const,
    buildHash,
    devSSR: false,
    getStaticQueryResult: (hash: string) => staticResults.get(hash),
  }
  fs.rmSync(path.join(publicDir, "assets"), { recursive: true, force: true })
  const tBundle = performance.now()
  const bundleActivity = reporter.activityTimer("building JavaScript and HTML renderer (Vite + Rolldown)")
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

  // ---- page & slice queries --------------------------------------------------------------
  const pages = [...state.pages.values()]
  const tQueries = performance.now()
  const progress = reporter.createProgress("run page queries", pages.length)
  progress.start()
  const sliceNames = [...state.slices.keys()]
  const sliceData: Record<string, unknown> = {}
  for (const [name, slice] of state.slices) {
    const component = state.components.get(slice.componentPath)
    let data: unknown
    if (component?.query) {
      const res = await runGraphQL(component.query, { ...slice.context }, `slice--${name}`)
      if (res.errors?.length) {
        queryErrors++
        reporter.error(`Error running slice query for "${name}":\n${res.errors.map((e) => e.message).join("\n")}`)
      }
      data = res.data
    }
    sliceData[name] = { componentChunkName: slice.componentChunkName, result: { data, sliceContext: slice.context } }
    const file = path.join(publicDir, "slice-data", `${name}.json`)
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(file, JSON.stringify(sliceData[name]))
  }
  const defaultSlicesMap = Object.fromEntries(sliceNames.map((n) => [n, n]))

  const results = new Array<string>(pages.length)
  await mapLimit(pages, 64, async (page, i) => {
    const component = state.components.get(page.componentPath)
    const result: { data?: unknown; pageContext: Record<string, unknown> } = { pageContext: page.context }
    if (component?.query) {
      const variables = { ...page, ...page.context }
      const res = await runGraphQL(component.query, variables, page.path)
      if (res.errors?.length) {
        queryErrors++
        reporter.error({
          id: "85925",
          context: { sourceMessage: `Error running page query for "${page.path}" (${page.componentPath}):\n${res.errors.map((e) => e.message).join("\n")}` },
        })
      }
      result.data = res.data
    }
    results[i] = JSON.stringify({ data: result.data, pageContext: result.pageContext })
    progress.tick()
  })
  progress.end()
  timings.pageQueries = performance.now() - tQueries
  if (queryErrors) reporter.panic(`Failed to run ${queryErrors} queries – see the errors above.`)

  await bundlePromise

  // ---- render HTML ---------------------------------------------------------------------------
  const manifest = readManifest(publicDir)
  fs.rmSync(path.join(publicDir, ".vite"), { recursive: true, force: true })
  const base = `${program.prefixPaths ? `${config.assetPrefix || ""}${config.pathPrefix || ""}` : ""}/`
  const assets = new AssetResolver(manifest, program.directory, base)
  const ssrBundle = path.join(program.cacheDir, "page-ssr", "render-page.mjs")
  const ssrHash = hashString(fs.readFileSync(ssrBundle, "utf8") + JSON.stringify(manifest) + JSON.stringify(sliceData) + GENERATOR)
  const htmlStateFile = path.join(program.cacheDir, "html-state.json")
  const previous = readHtmlState(htmlStateFile)
  const nextState: HtmlState = { ssrHash, pages: {} }
  const pagePrefix = program.prefixPaths ? `${config.assetPrefix || ""}${config.pathPrefix || ""}` : ""
  const sliceComponents = [...state.slices.values()].map((s) => s.componentPath)

  const tasks: RenderTask[] = []
  let skipped = 0
  pages.forEach((page: Page, i) => {
    const slicesMap = { ...defaultSlicesMap, ...page.slices }
    const resultJson = results[i]!
    const htmlFile = generateHtmlPath(publicDir, page.path)
    const pageDataFile = generatePageDataPath(publicDir, page.path)
    const digest = hashString(`${page.componentChunkName}|${page.matchPath ?? ""}|${resultJson}|${JSON.stringify(slicesMap)}`)
    nextState.pages[page.path] = digest
    if (previous?.ssrHash === ssrHash && previous.pages[page.path] === digest && fs.existsSync(htmlFile) && fs.existsSync(pageDataFile)) {
      skipped++
      return
    }
    const fixed = page.path === "/" ? "index" : page.path.replace(/^\/|\/$/g, "")
    tasks.push({
      pagePath: page.path,
      componentChunkName: page.componentChunkName,
      matchPath: page.matchPath,
      resultJson,
      slicesMap,
      assets: assets.forComponents([page.componentPath, ...(sliceNames.length ? sliceComponents : [])]),
      pageDataUrl: `${pagePrefix}/page-data/${fixed}/page-data.json`,
      htmlFile,
      pageDataFile,
    })
  })
  // remove output of deleted pages
  if (previous) {
    for (const oldPath of Object.keys(previous.pages)) {
      if (nextState.pages[oldPath]) continue
      fs.rmSync(generateHtmlPath(publicDir, oldPath), { force: true })
      fs.rmSync(path.dirname(generatePageDataPath(publicDir, oldPath)), { recursive: true, force: true })
    }
  }

  const tRender = performance.now()
  const renderProgress = reporter.createProgress("building static HTML for pages", pages.length)
  renderProgress.start()
  if (skipped) renderProgress.tick(skipped)
  const rendererOptions = {
    ssrBundle,
    buildHash,
    inlinePageData: !!config.inlinePageData,
    inlineCss: !!config.inlineCss,
    publicDir,
    slices: sliceData,
    generator: GENERATOR,
  }
  let pool: RenderPool | undefined
  let renderErrors: Array<{ pagePath: string; message: string; stack?: string }> = []
  if (tasks.length) {
    const workers = defaultWorkerCount(config.renderWorkers)
    pool = tasks.length < IN_PROCESS_THRESHOLD || workers === 1 ? await createInProcessPool(rendererOptions) : createWorkerPool(rendererOptions, workers)
    const batches: RenderTask[][] = []
    for (let i = 0; i < tasks.length; i += BATCH_SIZE) batches.push(tasks.slice(i, i + BATCH_SIZE))
    try {
      await Promise.all(
        batches.map(async (batch) => {
          const res = await pool!.render(batch)
          renderProgress.tick(res.rendered)
          renderErrors = renderErrors.concat(res.errors)
        }),
      )
    } finally {
      await pool.close()
    }
    renderProgress.setStatus(`${pool.size} ${pool.size === 1 ? "thread" : "workers"}${skipped ? `, ${skipped} unchanged` : ""}`)
  } else renderProgress.setStatus(`${skipped} unchanged`)
  renderProgress.end()
  timings.render = performance.now() - tRender
  if (renderErrors.length) {
    for (const e of renderErrors.slice(0, 10)) reporter.error(`Building static HTML failed for path "${e.pagePath}"\n\n${e.stack ?? e.message}`)
    reporter.panic(`Building static HTML failed for ${renderErrors.length} page(s)`)
  }
  fs.writeFileSync(htmlStateFile, JSON.stringify(nextState))
  fs.writeFileSync(path.join(program.cacheDir, "match-paths.json"), JSON.stringify(computeMatchPaths()))
  fs.writeFileSync(path.join(program.cacheDir, "redirects.json"), JSON.stringify(store.getState().redirects))
  await fs.promises.mkdir(path.join(publicDir, "page-data"), { recursive: true })
  await fs.promises.writeFile(path.join(publicDir, "page-data", "app-data.json"), JSON.stringify({ webpackCompilationHash: buildHash }))

  activity = reporter.activityTimer("onPostBuild")
  activity.start()
  await apiRunnerNode("onPostBuild", { graphql: graphqlForApis })
  await waitUntilAllJobsComplete()
  activity.end()

  await persistState()
  timings.total = performance.now() - t0
  reporter.success(`Done building ${pages.length} pages in ${(timings.total / 1000).toFixed(2)}s (${runtimeName})`)
  return { pages: pages.length, rendered: tasks.length, skipped, timings }
}
