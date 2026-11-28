import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { isMainThread, parentPort, workerData } from "node:worker_threads"
import type { RendererDescriptor } from "../renderer"
import { pageDataPrefix } from "./page-data"

export interface RenderTask {
  pagePath: string
  componentChunkName: string
  matchPath?: string
  /** JSON string of `{ data, pageContext }` */
  resultJson: string
  assets: { scripts: string[]; modulePreloads: string[]; stylesheets: string[] }
  pageDataUrl: string
  htmlFile: string
  pageDataFile: string
  /**
   * the static query hashes (JSON) of the page-data.json the result was read from, when that file
   * is otherwise what this task writes: it is written again only if they changed
   */
  pageDataStaticQueryHashes?: string
}

export interface RendererOptions {
  ssrBundle: string
  buildHash: string
  inlinePageData: boolean
  inlineCss: boolean
  publicDir: string
  generator: string
  /** gatsby-config `renderer` (resolved) and the site directory, for the Node hooks render workers need */
  renderer?: { descriptor: RendererDescriptor; root: string }
}

export interface RenderBatchResult {
  rendered: number
  errors: Array<{ pagePath: string; message: string; stack?: string }>
  staticQueryHashes: Record<string, string[]>
}

const cssCache = new Map<string, string>()

/**
 * Writes a page's file, creating its directory only when it's missing: the build creates the
 * directories of new pages before rendering them (output-dirs.ts), and those of pages built before
 * are there – a mkdir per file would cost a threadpool round trip (and a syscall or two) per page
 * for nothing. (A page's HTML and page-data files are written at the same time, and a recursive
 * mkdir doesn't fail when another one created the directory first.)
 */
export async function writeOutput(file: string, data: string) {
  try {
    await fs.promises.writeFile(file, data)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(file, data)
  }
}

/** pages of a batch in flight: one renders while the files of the one before are written */
const RENDER_CONCURRENCY = 2

/**
 * Pages are rendered one at a time (writing a page's files overlaps the next render): plugins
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
  const mod = await import(pathToFileURL(options.ssrBundle).href)
  const renderPage = mod.renderPage as (
    input: any,
  ) => Promise<{ html: string; staticQueryHashes: string[] }>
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

  async function renderTask(task: RenderTask) {
    const styles = options.inlineCss ? await inlineStyles(task.assets.stylesheets) : undefined
    // (parsed when it's the page's turn: the tasks of a batch wait for each other, and only one
    // page's data is alive as objects at a time – pages with large query results)
    const { html, staticQueryHashes } = await oneAtATime(() =>
      renderPage({
        pagePath: task.pagePath,
        pageData: {
          componentChunkName: task.componentChunkName,
          path: task.pagePath,
          ...(task.matchPath ? { matchPath: task.matchPath } : {}),
          result: JSON.parse(task.resultJson),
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
    const sq = JSON.stringify(staticQueryHashes)
    // (the same hashes: the file already holds what this would write – it keeps its mtime, and
    // rendering again after a template edit writes only the HTML)
    const writePageData = sq !== task.pageDataStaticQueryHashes
    await Promise.all([
      writePageData &&
        writeOutput(
          task.pageDataFile,
          pageDataPrefix(task.componentChunkName, task.pagePath, task.matchPath) +
            `${task.resultJson},"staticQueryHashes":${sq},"slicesMap":{}}`,
        ),
      writeOutput(task.htmlFile, html),
    ])
    return { staticQueryHashes }
  }

  async function renderBatch(tasks: RenderTask[]): Promise<RenderBatchResult> {
    const result: RenderBatchResult = {
      rendered: 0,
      errors: [],
      staticQueryHashes: {},
    }
    // (RENDER_CONCURRENCY pages at a time: a page's files are written while the next one renders.
    // React 19 renders a page in microtasks – with all pages of a batch started at once, no write
    // would complete before the last page is rendered, and every page's HTML and page data would be
    // in memory together)
    let next = 0
    const run = async () => {
      while (next < tasks.length) {
        const task = tasks[next++]!
        try {
          const out = await renderTask(task)
          result.staticQueryHashes[task.pagePath] = out.staticQueryHashes
          result.rendered++
        } catch (e) {
          const err = e as Error
          result.errors.push({
            pagePath: task.pagePath,
            message: err?.message ?? String(e),
            stack: err?.stack,
          })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(RENDER_CONCURRENCY, tasks.length) }, run))
    return result
  }

  return { renderBatch }
}

if (!isMainThread && parentPort && workerData?.__littleGatsbyRenderWorker) {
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
  // (the pool sends batches once the bundle is loaded – a failure is reported with each batch)
  void rendererPromise.then(
    () => port.postMessage({ type: "ready" }),
    () => port.postMessage({ type: "ready" }),
  )
  port.on("message", async (msg: { id: number; tasks: RenderTask[] }) => {
    try {
      const renderer = await rendererPromise
      const result = await renderer.renderBatch(msg.tasks)
      port.postMessage({ id: msg.id, result })
    } catch (e) {
      port.postMessage({ id: msg.id, error: (e as Error)?.stack ?? String(e) })
    }
  })
}
