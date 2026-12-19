import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { performance } from "node:perf_hooks"
import { isMainThread, parentPort, threadId, workerData } from "node:worker_threads"
import type { RendererDescriptor } from "../renderer"
import { reporter } from "../reporter"
import { threadCpuMs, watchGarbageCollections } from "../utils/memory"
import { pageDataPrefix, readPageDataResult } from "./page-data"
import { createPageWriter } from "./page-files"

export interface RenderTask {
  pagePath: string
  componentChunkName: string
  matchPath?: string
  /**
   * JSON string of `{ data, pageContext }`. Unset: the page's query result didn't change, and is
   * read from its page-data.json by the thread that renders it (when the file is gone or has no
   * result, the page is reported `missing` and not rendered)
   */
  resultJson?: string
  assets: { scripts: string[]; modulePreloads: string[]; stylesheets: string[] }
  pageDataUrl: string
  htmlFile: string
  pageDataFile: string
  /**
   * the static query hashes (JSON) of the page-data.json the result was read from, when that file
   * is otherwise what this task writes: it is written again only if they changed (set by the
   * renderer when it reads the result)
   */
  pageDataStaticQueryHashes?: string
  /** an earlier build wrote the page's files: they are overwritten in place (see writePageFile) */
  filesExist?: boolean
  /** the page's directories exist: the main thread created them (see createDirectoriesAhead) */
  dirsMade?: boolean
}

export interface RendererOptions {
  ssrBundle: string
  buildHash: string
  inlinePageData: boolean
  inlineCss: boolean
  publicDir: string
  /** content of `<meta name="generator">`, `false` for none (gatsby-config `generatorMeta: false`) */
  generator: string | false
  /** gatsby-config `renderer` (resolved) and the site directory, for the Node hooks render workers need */
  renderer?: { descriptor: RendererDescriptor; root: string }
}

export interface RenderBatchResult {
  rendered: number
  errors: Array<{ pagePath: string; message: string; stack?: string }>
  staticQueryHashes: Record<string, string[]>
  /** pages without `resultJson` whose page-data.json had no result to read: not rendered */
  missing: string[]
  /** writing the pages' page-data.json files (part of the rendering's time) */
  pageData: PageDataStats
}

/**
 * Writing page-data.json files – they are written by the thread that renders the page, between
 * pages: their time is part of the rendering's. `ms` and `cpuMs` are the time and CPU time of the
 * thread for them (building the file's content and writing it); the files written in the
 * background (`background`, a slow disk, see createPageWriter) count only for starting the write.
 */
export interface PageDataStats {
  /** files written (a file that already held the same content is not) */
  files: number
  /** of them: written in the background, while the thread rendered on */
  background: number
  ms: number
  /** unset where the CPU time is not measured per thread */
  cpuMs?: number
}

export const emptyPageDataStats = (): PageDataStats => ({ files: 0, background: 0, ms: 0 })

/** adds `stats` to `sum` */
export function addPageDataStats(sum: PageDataStats, stats: PageDataStats | undefined) {
  if (!stats) return
  sum.files += stats.files
  sum.background += stats.background
  sum.ms += stats.ms
  if (stats.cpuMs !== undefined) sum.cpuMs = (sum.cpuMs ?? 0) + stats.cpuMs
}

/** what a render worker thread says about itself with each batch (totals since it started) */
export interface RenderThreadStats {
  /** the time (ms) V8 paused it for garbage collections, as far as reported (0: not measured) */
  gcMs: number
  /** its CPU time (ms), undefined where that is not measured per thread */
  cpuMs: number | undefined
}

const cssCache = new Map<string, string>()

/**
 * Pages are rendered one at a time (also by concurrent batches of the in-process pool): plugins
 * keep per-page state in module scope between rendering and `onRenderBody` – react-helmet's
 * `Helmet.renderStatic()` in gatsby-plugin-react-helmet, a react-helmet-async context created in
 * `wrapRootElement` – and would read another page's state if pages interleaved (Gatsby renders
 * one at a time, too). Rendering is mostly synchronous work in this thread anyway: it costs about
 * 10% of the render step (5,000 pages), and a page that waits (Suspense) holds up the next ones.
 */
let renderQueue: Promise<unknown> = Promise.resolve()
function oneAtATime<T>(render: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(render, render)
  renderQueue = run.catch(() => {})
  return run
}

/** Creates the page renderer (used in worker threads and in-process for small sites). */
export async function createRenderer(options: RendererOptions) {
  const writer = createPageWriter({
    onSlow: (ms) =>
      reporter.verbose(
        `writing page files several at a time: this disk takes ${ms.toFixed(1)} ms to write one${isMainThread ? "" : ` (thread ${threadId})`}`,
      ),
  })
  const mod = await import(pathToFileURL(options.ssrBundle).href)
  const renderPage = mod.renderPage as (
    input: any,
  ) => Promise<{ html: string; parts?: string[]; staticQueryHashes: string[] }>
  const inlineStyles = async (hrefs: string[]) => {
    const out: Array<{ href: string; content: string }> = []
    for (const href of hrefs) {
      let content = cssCache.get(href)
      if (content === undefined) {
        const rel = href.replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "")
        const candidates = [
          path.join(options.publicDir, rel),
          path.join(options.publicDir, rel.split("/").slice(1).join("/")),
        ]
        content = ""
        for (const c of candidates) {
          try {
            content = await fs.promises.readFile(c, "utf8")
            break
          } catch {}
        }
        cssCache.set(href, content)
      }
      out.push({ href, content })
    }
    return out
  }

  /**
   * Renders the page (false: it had no result, see `missing`) and writes its files – `written`:
   * they are being written (a slow disk, see createPageWriter), the page is done when it settles
   */
  async function renderTask(
    task: RenderTask,
    pageDataStats: PageDataStats,
  ): Promise<{ staticQueryHashes: string[]; written?: Promise<unknown> } | false> {
    let { resultJson, pageDataStaticQueryHashes } = task
    if (resultJson === undefined) {
      // (read here, not by the thread that sends the tasks: in parallel, and not copied over)
      const cached = readPageDataResult(
        task.pageDataFile,
        task.componentChunkName,
        task.pagePath,
        task.matchPath,
      )
      if (!cached) return false
      resultJson = cached.resultJson
      pageDataStaticQueryHashes = cached.staticQueryHashes
    }
    const json = resultJson
    const styles = options.inlineCss ? await inlineStyles(task.assets.stylesheets) : undefined
    // (parsed when it's the page's turn: the tasks of a batch wait for each other, and only one
    // page's data is alive as objects at a time – pages with large query results)
    const rendered = await oneAtATime(() =>
      renderPage({
        pagePath: task.pagePath,
        pageData: {
          componentChunkName: task.componentChunkName,
          path: task.pagePath,
          ...(task.matchPath ? { matchPath: task.matchPath } : {}),
          result: JSON.parse(json),
          staticQueryHashes: [] as string[],
          slicesMap: {},
        },
        scripts: task.assets.scripts,
        modulePreloads: task.assets.modulePreloads,
        stylesheets: options.inlineCss ? [] : task.assets.stylesheets,
        inlineStyles: styles,
        pageDataUrl: task.pageDataUrl,
        inlinePageData: options.inlinePageData,
        buildHash: options.buildHash,
        generator: options.generator,
      }),
    )
    const { staticQueryHashes } = rendered
    const sq = JSON.stringify(staticQueryHashes)
    // (the same hashes: the file already holds what this would write – it keeps its mtime, and
    // rendering again after a template edit writes only the HTML)
    let pageData: Promise<void> | undefined
    if (sq !== pageDataStaticQueryHashes) {
      const from = performance.now()
      const cpu = threadCpuMs()
      // (in parts: the result is not copied into a string of the whole file)
      pageData = writer.write(
        task.pageDataFile,
        [
          pageDataPrefix(task.componentChunkName, task.pagePath, task.matchPath),
          json,
          `,"staticQueryHashes":${sq},"slicesMap":{}}`,
        ],
        !!task.filesExist,
      )
      const cpuTo = threadCpuMs()
      const ms = performance.now() - from
      pageDataStats.ms += ms
      // (at most the time: the thread's CPU time is coarser than a write of a file takes)
      if (cpu !== undefined && cpuTo !== undefined)
        pageDataStats.cpuMs = (pageDataStats.cpuMs ?? 0) + Math.min(ms, cpuTo - cpu)
      pageDataStats.files++
      if (pageData) pageDataStats.background++
    }
    // (the document in parts, see renderPage – not joined into `html`)
    const page = writer.write(task.htmlFile, rendered.parts ?? rendered.html, !!task.filesExist)
    const written = pageData && page ? Promise.all([pageData, page]) : (pageData ?? page)
    return { staticQueryHashes, written }
  }

  async function renderBatch(tasks: RenderTask[]): Promise<RenderBatchResult> {
    const result: RenderBatchResult = {
      rendered: 0,
      errors: [],
      staticQueryHashes: {},
      missing: [],
      pageData: emptyPageDataStats(),
    }
    const done = (task: RenderTask, staticQueryHashes: string[]) => {
      result.staticQueryHashes[task.pagePath] = staticQueryHashes
      result.rendered++
    }
    const failed = (task: RenderTask, e: unknown) => {
      const err = e as Error
      result.errors.push({
        pagePath: task.pagePath,
        message: err?.message ?? String(e),
        stack: err?.stack,
      })
    }
    /** pages whose files are being written (a slow disk: see createPageWriter) */
    const writing = new Set<Promise<void>>()
    // (one page at a time, its files written before the next one renders: only one page's HTML
    // and page data are in memory. React 19 renders a page in microtasks – with all pages of a
    // batch started at once, every page's HTML and page data would be in memory together. On a
    // disk that is slow to write to, the files of a few pages are written while the next ones
    // render: the batch is done when all of them are)
    for (const task of tasks) {
      try {
        const page = await renderTask(task, result.pageData)
        if (!page) result.missing.push(task.pagePath)
        else if (!page.written) done(task, page.staticQueryHashes)
        else {
          const settled: Promise<void> = page.written
            .then(
              () => done(task, page.staticQueryHashes),
              (e) => failed(task, e),
            )
            .finally(() => writing.delete(settled))
          writing.add(settled)
          if (writing.size >= writer.window) await Promise.race(writing)
        }
      } catch (e) {
        failed(task, e)
      }
      // The event loop turns after every page: React schedules a callback per render (setImmediate
      // on Node, setTimeout on Bun) that holds the page's request – its element tree and parsed
      // result. Nothing here waits for I/O (the files are written synchronously), so without this
      // no callback would run until the batch (in the main thread: the whole render step) ended,
      // and every page rendered meanwhile would stay in memory.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    await Promise.all(writing)
    return result
  }

  return { renderBatch }
}

if (!isMainThread && parentPort && workerData?.__goatlyRenderWorker) {
  const port = parentPort
  const options = workerData.options as RendererOptions
  // externals of the SSR bundle are loaded by this thread: they get the renderer's Node hooks
  const rendererPromise = options.renderer
    ? import("../renderer")
        .then(({ useRenderer }) =>
          useRenderer(options.renderer!.descriptor, options.renderer!.root),
        )
        .then(() => createRenderer(options))
    : createRenderer(options)
  // (the pool sends batches once the bundle is loaded – a failure is reported with each batch,
  // and with `ready` for a query worker's render thread, see render-thread.ts)
  void rendererPromise.then(
    () => port.postMessage({ type: "ready" }),
    (e) => port.postMessage({ type: "ready", error: (e as Error)?.stack ?? String(e) }),
  )
  let gcMs = 0
  watchGarbageCollections((collection) => (gcMs += collection.ms))
  const stats = (): RenderThreadStats => ({ gcMs, cpuMs: threadCpuMs() })
  port.on("message", async (msg: { id: number; tasks: RenderTask[] }) => {
    try {
      const renderer = await rendererPromise
      const result = await renderer.renderBatch(msg.tasks)
      port.postMessage({ id: msg.id, result, stats: stats() })
    } catch (e) {
      port.postMessage({ id: msg.id, error: (e as Error)?.stack ?? String(e) })
    }
  })
}
