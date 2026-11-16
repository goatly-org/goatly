import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { isMainThread, parentPort, workerData } from "node:worker_threads"

export interface RenderTask {
  pagePath: string
  componentChunkName: string
  matchPath?: string
  /** JSON string of `{ data, pageContext }` */
  resultJson: string
  slicesMap: Record<string, string>
  assets: { scripts: string[]; modulePreloads: string[]; stylesheets: string[] }
  pageDataUrl: string
  htmlFile: string
  pageDataFile: string
}

export interface RendererOptions {
  ssrBundle: string
  buildHash: string
  inlinePageData: boolean
  inlineCss: boolean
  publicDir: string
  slices: Record<string, unknown>
  generator: string
  /** Partytown snippet configuration (off-main-thread scripts) */
  partytown: { basePath: string; proxiedURLs: string[] }
}

export interface RenderBatchResult {
  /** pages that used off-main-thread (Partytown) scripts */
  partytownPages: string[]
  rendered: number
  errors: Array<{ pagePath: string; message: string; stack?: string }>
  staticQueryHashes: Record<string, string[]>
}

const cssCache = new Map<string, string>()

/** Creates the page renderer (used in worker threads and in-process for small sites). */
export async function createRenderer(options: RendererOptions) {
  const mod = await import(pathToFileURL(options.ssrBundle).href)
  const renderPage = mod.renderPage as (
    input: any,
  ) => Promise<{ html: string; staticQueryHashes: string[]; partytown?: boolean }>
  const { createPartytownSnippet } = await import("../partytown")
  const partytownSnippet = await createPartytownSnippet(options.partytown)
  const createdDirs = new Set<string>()
  const ensureDir = async (file: string) => {
    const dir = path.dirname(file)
    if (createdDirs.has(dir)) return
    await fs.promises.mkdir(dir, { recursive: true })
    createdDirs.add(dir)
  }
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
    const result = JSON.parse(task.resultJson)
    const pageData = {
      componentChunkName: task.componentChunkName,
      path: task.pagePath,
      ...(task.matchPath ? { matchPath: task.matchPath } : {}),
      result,
      staticQueryHashes: [] as string[],
      slicesMap: task.slicesMap,
    }
    const { html, staticQueryHashes, partytown } = await renderPage({
      pagePath: task.pagePath,
      pageData,
      slices: options.slices,
      scripts: task.assets.scripts,
      modulePreloads: task.assets.modulePreloads,
      stylesheets: options.inlineCss ? [] : task.assets.stylesheets,
      inlineStyles: options.inlineCss ? await inlineStyles(task.assets.stylesheets) : undefined,
      pageDataUrl: task.pageDataUrl,
      inlinePageData: options.inlinePageData,
      buildHash: options.buildHash,
      generator: options.generator,
      partytownSnippet,
    })
    const pageDataJson =
      `{"componentChunkName":${JSON.stringify(task.componentChunkName)},"path":${JSON.stringify(task.pagePath)},` +
      (task.matchPath ? `"matchPath":${JSON.stringify(task.matchPath)},` : "") +
      `"result":${task.resultJson},"staticQueryHashes":${JSON.stringify(staticQueryHashes)},"slicesMap":${JSON.stringify(task.slicesMap)}}`
    await Promise.all([ensureDir(task.htmlFile), ensureDir(task.pageDataFile)])
    await Promise.all([
      fs.promises.writeFile(task.pageDataFile, pageDataJson),
      fs.promises.writeFile(task.htmlFile, html),
    ])
    return { staticQueryHashes, partytown: !!partytown }
  }

  async function renderBatch(tasks: RenderTask[]): Promise<RenderBatchResult> {
    const result: RenderBatchResult = {
      rendered: 0,
      errors: [],
      staticQueryHashes: {},
      partytownPages: [],
    }
    await Promise.all(
      tasks.map(async (task) => {
        try {
          const out = await renderTask(task)
          result.staticQueryHashes[task.pagePath] = out.staticQueryHashes
          if (out.partytown) result.partytownPages.push(task.pagePath)
          result.rendered++
        } catch (e) {
          const err = e as Error
          result.errors.push({
            pagePath: task.pagePath,
            message: err?.message ?? String(e),
            stack: err?.stack,
          })
        }
      }),
    )
    return result
  }

  return { renderBatch }
}

if (!isMainThread && parentPort && workerData?.__littleGatsbyRenderWorker) {
  const port = parentPort
  const rendererPromise = createRenderer(workerData.options as RendererOptions)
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
