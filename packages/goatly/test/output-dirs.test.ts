import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import {
  createDirectoriesAhead,
  createDirectoryMaker,
  outputDirs,
} from "../src/node/build/output-dirs"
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

describe("output directories of a thread that renders the pages itself", () => {
  const tasksOf = (publicDir: string) => pagePaths.map((p) => taskFor(publicDir, p))
  const pages = (publicDir: string, from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => taskFor(publicDir, `/p/${from + i}/`))

  /** a disk on which a synchronous mkdir takes `ms.sync` (or what `ms.of` says for the nth one) */
  const disk = (ms: { sync: number; of?: (n: number) => number }) => {
    let t = 0
    const made: Array<[string, unknown]> = []
    return {
      ms,
      made,
      /** the plain mkdirs (a recursive one follows a plain one that found no parent) */
      plain: () => made.filter(([, options]) => options === undefined).map(([dir]) => dir),
      now: () => t,
      mkdirSync: (dir: string, options?: { recursive: true }) => {
        t += ms.of?.(made.length) ?? ms.sync
        made.push([dir, options])
        return fs.mkdirSync(dir, options)
      },
    }
  }

  it("creates them synchronously while that is fast: each once, parents as needed", () => {
    const publicDir = freshDir()
    const fast = disk({ sync: 0.01 })
    const mkdir = vi.spyOn(fs.promises, "mkdir")
    const dirs = createDirectoryMaker(publicDir, { sync: true, ...fast })
    // (nothing to wait for)
    expect(dirs.ensure(outputDirs(tasksOf(publicDir)))).toBeUndefined()
    expect(dirsUnder(publicDir)).toEqual(expectedDirs)
    expect(mkdir).not.toHaveBeenCalled()
    // a plain mkdir each, a recursive one only after it found no parent
    const plain = fast.plain()
    expect(new Set(plain).size).toBe(plain.length)
    for (const [dir, options] of fast.made) if (options) expect(plain).toContain(dir)
    // (known: nothing to do for them again; more directories are still made synchronously)
    fast.made.length = 0
    expect(dirs.ensure(outputDirs(tasksOf(publicDir)))).toBeUndefined()
    expect(fast.made).toEqual([])
    expect(dirs.ensure(outputDirs(pages(publicDir, 0, 200)))).toBeUndefined()
    expect(fs.existsSync(path.join(publicDir, "p", "199"))).toBe(true)
    expect(fs.existsSync(path.join(publicDir, "page-data", "p", "199"))).toBe(true)
    expect(mkdir).not.toHaveBeenCalled()
  })

  it("tolerates directories that exist, and leaves one it can't create to the renderer", () => {
    const publicDir = freshDir()
    fs.mkdirSync(path.join(publicDir, "blog", "2024"), { recursive: true })
    // (a file where a directory would go)
    fs.writeFileSync(path.join(publicDir, "docs"), "")
    const dirs = createDirectoryMaker(publicDir, { sync: true, ...disk({ sync: 0.01 }) })
    expect(dirs.ensure(outputDirs(tasksOf(publicDir)))).toBeUndefined()
    expect(dirsUnder(publicDir)).toEqual(
      expectedDirs.filter((dir) => dir !== "docs" && !dir.startsWith(`docs${path.sep}`)),
    )
    // (asked again, it tries again: the directory was not remembered as made)
    fs.rmSync(path.join(publicDir, "docs"))
    expect(dirs.ensure(outputDirs(tasksOf(publicDir)))).toBeUndefined()
    expect(dirsUnder(publicDir)).toEqual(expectedDirs)
  })

  it("takes a slow mkdir now and then for what it is", () => {
    const publicDir = freshDir()
    // (the thread lost its CPU for 5 ms during every 10th mkdir)
    const fast = disk({ sync: 0.01, of: (n) => (n % 10 === 9 ? 5 : 0.01) })
    const dirs = createDirectoryMaker(publicDir, { sync: true, ...fast })
    expect(dirs.ensure(outputDirs(pages(publicDir, 0, 300)))).toBeUndefined()
    expect(fast.plain().length).toBeGreaterThanOrEqual(600)
  })

  it("goes through the thread pool while the disk is slow, and tries it again", async () => {
    const publicDir = freshDir()
    const slow = disk({ sync: 2 })
    const mkdir = vi.spyOn(fs.promises, "mkdir")
    const dirs = createDirectoryMaker(publicDir, { sync: true, ...slow })
    // 8 slow mkdirs tell: the others of the batch go through the pool already
    const first = dirs.ensure(outputDirs(pages(publicDir, 0, 50)))
    expect(first).toBeInstanceOf(Promise)
    await first
    expect(slow.plain()).toHaveLength(8)
    expect(mkdir).toHaveBeenCalled()
    for (let i = 0; i < 50; i++) {
      expect(fs.existsSync(path.join(publicDir, "p", String(i)))).toBe(true)
      expect(fs.existsSync(path.join(publicDir, "page-data", "p", String(i)))).toBe(true)
    }
    // (made through the pool, they are known as well)
    mkdir.mockClear()
    expect(dirs.ensure(outputDirs(pages(publicDir, 0, 50)))).toBeUndefined()
    expect(mkdir).not.toHaveBeenCalled()
    // the 1,024th directory after that tries the disk: two slow mkdirs tell that it still is
    slow.made.length = 0
    await dirs.ensure(outputDirs(pages(publicDir, 50, 600)))
    expect(slow.plain()).toHaveLength(2)
    // …the next try comes after twice as many, and finds a fast disk: synchronous again after 32
    slow.made.length = 0
    slow.ms.sync = 0.01
    await dirs.ensure(outputDirs(pages(publicDir, 600, 1700)))
    expect(slow.plain().length).toBeGreaterThanOrEqual(32)
    mkdir.mockClear()
    expect(dirs.ensure(outputDirs(pages(publicDir, 1700, 1750)))).toBeUndefined()
    expect(mkdir).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(publicDir, "page-data", "p", "1749"))).toBe(true)
  })
})

describe("output directories made ahead by the main thread", () => {
  type Item = { path: string; dirsMade?: boolean; built?: boolean }
  const itemsOf = (n: number): Item[] =>
    Array.from({ length: n }, (_, i) => ({ path: `/p/${i}/`, built: i % 7 === 3 }))
  const dirsOf = (publicDir: string) => (item: Item) =>
    item.built
      ? undefined
      : [
          path.dirname(generateHtmlPath(publicDir, item.path)),
          path.dirname(generatePageDataPath(publicDir, item.path)),
        ]
  const exists = (publicDir: string, i: number) =>
    fs.existsSync(path.join(publicDir, "p", String(i))) &&
    fs.existsSync(path.join(publicDir, "page-data", "p", String(i)))
  /** a clock that moves `ms` with each synchronous mkdir, and the slices to run by hand */
  const manual = (ms: number) => {
    let t = 0
    const slices: Array<() => void> = []
    return {
      slices,
      now: () => t,
      mkdirSync: (dir: string, options?: { recursive: true }) => {
        t += ms
        return fs.mkdirSync(dir, options)
      },
      schedule: (next: () => void) => void slices.push(next),
      /** runs the slices until none is left; how many ran */
      drain() {
        let ran = 0
        while (slices.length) {
          slices.shift()!()
          ran++
        }
        return ran
      },
    }
  }

  it("makes the directories of the items after those handed out, and tells which", () => {
    const publicDir = freshDir()
    const items = itemsOf(1200)
    const clock = manual(0.001)
    const ahead = createDirectoriesAhead(publicDir, items, {
      dirsOf: dirsOf(publicDir),
      made: (item) => (item.dirsMade = true),
      ...clock,
    })
    // (nothing before it is asked)
    expect(clock.slices).toHaveLength(0)
    // the first 10 were handed out: the next 512 are made, not those 10
    ahead.handedOut(10)
    expect(clock.slices).toHaveLength(1)
    // (asked again before it ran: one slice still)
    ahead.handedOut(10)
    expect(clock.slices).toHaveLength(1)
    clock.drain()
    for (let i = 0; i < items.length; i++) {
      const ahead = i >= 10 && i < 522 && !items[i]!.built
      expect(items[i]!.dirsMade === true, `item ${i}`).toBe(ahead)
      expect(exists(publicDir, i), `item ${i}`).toBe(ahead)
    }
    // further: up to 512 past the next one handed out, and never past the end
    ahead.handedOut(1000)
    clock.drain()
    expect(items.slice(522, 1000).some((item) => item.dirsMade)).toBe(false)
    expect(items.slice(1000).every((item) => (item.dirsMade === true) === !item.built)).toBe(true)
    expect(exists(publicDir, 1199)).toBe(true)
    ahead.handedOut(1200)
    expect(clock.slices).toHaveLength(0)
  })

  it("gives the main thread back after a slice", () => {
    const publicDir = freshDir()
    const items = itemsOf(600)
    // (0.04 ms a mkdir: a slice of 0.5 ms asks for 8 items' directories at a time, and ends after them)
    const clock = manual(0.04)
    const mkdir = vi.spyOn(fs.promises, "mkdir")
    const ahead = createDirectoriesAhead(publicDir, items, {
      dirsOf: dirsOf(publicDir),
      made: (item) => (item.dirsMade = true),
      ...clock,
    })
    ahead.handedOut(0)
    clock.slices.shift()!()
    const last = items.findLastIndex((item) => item.dirsMade)
    expect(last).toBe(7)
    // the next slice was scheduled; meanwhile pages were handed out
    expect(clock.slices).toHaveLength(1)
    ahead.handedOut(100)
    expect(clock.slices).toHaveLength(1)
    expect(clock.drain()).toBeGreaterThan(10)
    // (skipped: those handed out meanwhile)
    expect(items.slice(last + 1, 100).some((item) => item.dirsMade)).toBe(false)
    expect(items.slice(100).every((item) => (item.dirsMade === true) === !item.built)).toBe(true)
    // (all synchronous)
    expect(mkdir).not.toHaveBeenCalled()
  })

  it("stops with the run", () => {
    const publicDir = freshDir()
    const items = itemsOf(100)
    const clock = manual(0.001)
    const ahead = createDirectoriesAhead(publicDir, items, {
      dirsOf: dirsOf(publicDir),
      made: (item) => (item.dirsMade = true),
      ...clock,
    })
    ahead.handedOut(0)
    ahead.stop()
    clock.drain()
    ahead.handedOut(50)
    expect(clock.slices).toHaveLength(0)
    expect(items.some((item) => item.dirsMade)).toBe(false)
    expect(fs.existsSync(publicDir)).toBe(false)
  })

  it("tells of those made through the thread pool when they are made", async () => {
    const publicDir = freshDir()
    const items = itemsOf(100)
    const mkdir = vi.spyOn(fs.promises, "mkdir")
    // (a slow disk: 2 ms a synchronous mkdir)
    const clock = manual(2)
    const ahead = createDirectoriesAhead(publicDir, items, {
      dirsOf: dirsOf(publicDir),
      made: (item) => (item.dirsMade = true),
      ...clock,
    })
    ahead.handedOut(0)
    await vi.waitFor(() => {
      clock.drain()
      expect(items.every((item) => (item.dirsMade === true) === !item.built)).toBe(true)
    })
    expect(mkdir).toHaveBeenCalled()
    for (let i = 0; i < items.length; i++) expect(exists(publicDir, i)).toBe(!items[i]!.built)
  })

  it("makes no more directories while those through the thread pool are made", async () => {
    const publicDir = freshDir()
    const items = itemsOf(1200)
    const real = fs.promises.mkdir.bind(fs.promises)
    let active = 0
    vi.spyOn(fs.promises, "mkdir").mockImplementation(async (...args) => {
      active++
      try {
        await new Promise((resolve) => setTimeout(resolve, 1))
        return await real(...args)
      } finally {
        active--
      }
    })
    // (a slow disk: 2 ms a synchronous mkdir; the pool's mkdirs in flight at each one)
    const clock = manual(2)
    const meanwhile: number[] = []
    const ahead = createDirectoriesAhead(publicDir, items, {
      dirsOf: dirsOf(publicDir),
      made: (item) => (item.dirsMade = true),
      ...clock,
      mkdirSync: (dir, options) => {
        meanwhile.push(active)
        return clock.mkdirSync(dir, options)
      },
    })
    ahead.handedOut(0)
    clock.drain()
    // (waiting for the pool: pages handed out meanwhile don't start a slice)
    expect(active).toBeGreaterThan(0)
    ahead.handedOut(10)
    expect(clock.slices).toHaveLength(0)
    ahead.handedOut(600)
    await vi.waitFor(
      () => {
        clock.drain()
        expect(
          items.slice(600, 1112).every((item) => (item.dirsMade === true) === !item.built),
        ).toBe(true)
      },
      { timeout: 10_000, interval: 1 },
    )
    // the disk was tried again (synchronously) after 1,024 directories, while none was being made
    expect(meanwhile.length).toBeGreaterThan(8)
    expect(meanwhile.every((n) => n === 0)).toBe(true)
  })

  it("a page whose directories it made renders without making them, to the same files", async () => {
    const publicDir = freshDir()
    const items = pagePaths.map((p) => ({ path: p, dirsMade: false }))
    const ahead = createDirectoriesAhead(publicDir, items, {
      dirsOf: (item) => outputDirs([taskFor(publicDir, item.path)]),
      made: (item) => (item.dirsMade = true),
      // (a fast disk: synchronous mkdirs)
      now: () => 0,
      schedule: (next) => next(),
    })
    ahead.handedOut(0)
    expect(items.every((item) => item.dirsMade)).toBe(true)
    expect(dirsUnder(publicDir)).toEqual(expectedDirs)
    // (the renderer writes synchronously, see writePageFile)
    const mkdir = vi.spyOn(fs, "mkdirSync")
    const tasks = items.map((item) => taskFor(publicDir, item.path, { dirsMade: true }))
    // (not even asked to make them)
    expect(outputDirs(tasks)).toEqual([])
    expect((await (await renderer(publicDir)).renderBatch(tasks)).errors).toEqual([])
    expect(mkdir).not.toHaveBeenCalled()
    const without = freshDir()
    expect(
      (await (await renderer(without)).renderBatch(pagePaths.map((p) => taskFor(without, p))))
        .errors,
    ).toEqual([])
    expect(filesUnder(publicDir)).toEqual(filesUnder(without))
  })
})
