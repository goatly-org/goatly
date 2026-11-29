import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { createDirectoryMaker, outputDirs } from "../src/node/build/output-dirs"
import { createRenderer, type RenderTask } from "../src/node/build/render-worker"
import {
  applyTrailingSlashOption,
  generateHtmlPath,
  generatePageDataPath,
} from "../src/node/utils/paths"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-output-dirs-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))
afterEach(() => vi.restoreAllMocks())

let n = 0
const freshDir = () => path.join(tmp, `public-${n++}`)

// (a renderer bundle that renders the page path and reports the static queries in the context)
const ssrBundle = path.join(tmp, "ssr.mjs")
fs.writeFileSync(
  ssrBundle,
  "export const renderPage = async ({ pagePath, pageData }) => ({ html: `<p>${pagePath}</p>`, staticQueryHashes: pageData.result.pageContext.sq ?? [] })\n",
)
const renderer = (publicDir: string) =>
  createRenderer({
    ssrBundle,
    buildHash: "b",
    inlinePageData: false,
    inlineCss: false,
    publicDir,
    generator: "",
  })

const pagePaths = [
  "/",
  "/404.html",
  "/404/",
  "/blog/",
  "/blog/2024/01/deep-post/",
  "/blog/2024/02/other/",
  // (trailingSlash "never")
  applyTrailingSlashOption("/docs/intro/", "never"),
  "/app/",
]
const taskFor = (publicDir: string, pagePath: string, extra: Partial<RenderTask> = {}) =>
  ({
    pagePath,
    componentChunkName: "component---t",
    ...(pagePath === "/app/" ? { matchPath: "/app/*" } : {}),
    resultJson: JSON.stringify({ data: { p: pagePath }, pageContext: {} }),
    assets: { scripts: [], modulePreloads: [], stylesheets: [] },
    pageDataUrl: "",
    htmlFile: generateHtmlPath(publicDir, pagePath),
    pageDataFile: generatePageDataPath(publicDir, pagePath),
    ...extra,
  }) as RenderTask

/** all directories under `dir`, relative to it */
function dirsUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort()
}

/** all files under `dir` with their contents, relative to it */
function filesUnder(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (e.isFile()) {
      const file = path.join(e.parentPath, e.name)
      out[path.relative(dir, file)] = fs.readFileSync(file, "utf8")
    }
  return out
}

const expectedDirs = [
  "404",
  "app",
  "blog",
  "blog/2024",
  "blog/2024/01",
  "blog/2024/01/deep-post",
  "blog/2024/02",
  "blog/2024/02/other",
  "docs",
  "docs/intro",
  "page-data",
  "page-data/404",
  "page-data/404.html",
  "page-data/app",
  "page-data/blog",
  "page-data/blog/2024",
  "page-data/blog/2024/01",
  "page-data/blog/2024/01/deep-post",
  "page-data/blog/2024/02",
  "page-data/blog/2024/02/other",
  "page-data/docs",
  "page-data/docs/intro",
  "page-data/index",
].map((d) => d.split("/").join(path.sep))

describe("output directories", () => {
  it("creates exactly the directories of the pages, each once, parents first", async () => {
    const publicDir = freshDir()
    const tasks = pagePaths.map((p) => taskFor(publicDir, p))
    // (/404.html and / write into the public directory itself)
    expect(outputDirs(tasks)).toContain(publicDir)
    const mkdir = vi.spyOn(fs.promises, "mkdir")
    const dirs = createDirectoryMaker(publicDir)
    // (batches at the same time share directories)
    await Promise.all([dirs.ensure(outputDirs(tasks)), dirs.ensure(outputDirs(tasks.slice(3)))])
    expect(dirsUnder(publicDir)).toEqual(expectedDirs)
    const made = mkdir.mock.calls.map(([dir, options]) => [dir, options])
    // the public directory recursively, the others once each with a plain mkdir
    expect(made).toContainEqual([publicDir, { recursive: true }])
    expect(made).toHaveLength(expectedDirs.length + 1)
    expect(made.filter(([dir]) => dir !== publicDir).every(([, o]) => o === undefined)).toBe(true)
    // (known: nothing to do for them again)
    mkdir.mockClear()
    await dirs.ensure(outputDirs(tasks))
    expect(mkdir).not.toHaveBeenCalled()
  })

  it("runs a bounded number of mkdirs at a time", async () => {
    const publicDir = freshDir()
    const real = fs.promises.mkdir.bind(fs.promises)
    let active = 0
    let most = 0
    vi.spyOn(fs.promises, "mkdir").mockImplementation(async (...args) => {
      most = Math.max(most, ++active)
      try {
        await new Promise((resolve) => setTimeout(resolve, 1))
        return await real(...args)
      } finally {
        active--
      }
    })
    const dirs = createDirectoryMaker(publicDir)
    const tasks = Array.from({ length: 100 }, (_, i) => taskFor(publicDir, `/p${i}/`))
    await Promise.all([dirs.ensure(outputDirs(tasks.slice(0, 50))), dirs.ensure(outputDirs(tasks))])
    expect(dirsUnder(publicDir)).toHaveLength(201)
    expect(most).toBe(16)
  })

  it("leaves out the directories of pages whose page-data.json was read", () => {
    const publicDir = freshDir()
    const tasks = [
      taskFor(publicDir, "/new/"),
      taskFor(publicDir, "/built/before/", { pageDataStaticQueryHashes: "[]" }),
    ]
    expect(outputDirs(tasks).sort()).toEqual(
      [path.join(publicDir, "new"), path.join(publicDir, "page-data", "new")].sort(),
    )
  })

  it("tolerates directories that exist, and ones created elsewhere at the same time", async () => {
    const publicDir = freshDir()
    fs.mkdirSync(path.join(publicDir, "blog", "2024"), { recursive: true })
    const tasks = pagePaths.map((p) => taskFor(publicDir, p))
    await Promise.all([
      createDirectoryMaker(publicDir).ensure(outputDirs(tasks)),
      createDirectoryMaker(publicDir).ensure(outputDirs(tasks)),
    ])
    expect(dirsUnder(publicDir)).toEqual(expectedDirs)
  })

  it("never rejects: a directory it can't create is left to the renderer", async () => {
    const publicDir = freshDir()
    fs.mkdirSync(publicDir)
    // (a file where a directory would go)
    fs.writeFileSync(path.join(publicDir, "blog"), "")
    const dirs = createDirectoryMaker(publicDir)
    await expect(
      dirs.ensure(outputDirs([taskFor(publicDir, "/blog/2024/01/deep-post/")])),
    ).resolves.toBeUndefined()
    expect(dirsUnder(publicDir)).toEqual(
      [
        "page-data",
        "page-data/blog",
        "page-data/blog/2024",
        "page-data/blog/2024/01",
        "page-data/blog/2024/01/deep-post",
      ].map((d) => d.split("/").join(path.sep)),
    )
  })

  it("the renderer creates missing directories when a write fails", async () => {
    // (not even the public directory exists: in-process rendering and direct use)
    const publicDir = freshDir()
    const { renderBatch } = await renderer(publicDir)
    // (the renderer writes synchronously, see writePageFile)
    const mkdir = vi.spyOn(fs, "mkdirSync")
    const res = await renderBatch(pagePaths.map((p) => taskFor(publicDir, p)))
    expect(res.errors).toEqual([])
    expect(res.rendered).toBe(pagePaths.length)
    expect(dirsUnder(publicDir)).toEqual(expectedDirs)
    expect(fs.readFileSync(path.join(publicDir, "404.html"), "utf8")).toBe("<p>/404.html</p>")
    expect(fs.readFileSync(path.join(publicDir, "docs", "intro", "index.html"), "utf8")).toBe(
      "<p>/docs/intro</p>",
    )
    expect(mkdir).toHaveBeenCalled()
    // with the directories there, it doesn't create any
    mkdir.mockClear()
    expect((await renderBatch(pagePaths.map((p) => taskFor(publicDir, p)))).errors).toEqual([])
    expect(mkdir).not.toHaveBeenCalled()
  })

  it("reports the error when a directory can't be created", async () => {
    const publicDir = freshDir()
    fs.mkdirSync(publicDir)
    fs.writeFileSync(path.join(publicDir, "blog"), "")
    const { renderBatch } = await renderer(publicDir)
    const res = await renderBatch([taskFor(publicDir, "/blog/post/")])
    expect(res.rendered).toBe(0)
    expect(res.errors).toHaveLength(1)
    expect(res.errors[0]!.message).toMatch(/ENOTDIR|EEXIST/)
  })

  it("renders the same files with and without creating the directories first", async () => {
    const withPrepass = freshDir()
    const without = freshDir()
    const tasks = (publicDir: string) => pagePaths.map((p) => taskFor(publicDir, p))
    await createDirectoryMaker(withPrepass).ensure(outputDirs(tasks(withPrepass)))
    // (the renderer writes synchronously, see writePageFile)
    const mkdir = vi.spyOn(fs, "mkdirSync")
    expect((await (await renderer(withPrepass)).renderBatch(tasks(withPrepass))).errors).toEqual([])
    // (the directories were there: no mkdir while rendering)
    expect(mkdir).not.toHaveBeenCalled()
    expect((await (await renderer(without)).renderBatch(tasks(without))).errors).toEqual([])
    expect(dirsUnder(withPrepass)).toEqual(dirsUnder(without))
    const files = filesUnder(withPrepass)
    expect(Object.keys(files)).toHaveLength(2 * pagePaths.length)
    expect(files).toEqual(filesUnder(without))
  })
})
