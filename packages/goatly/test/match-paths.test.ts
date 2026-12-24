import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { freshState } from "./helpers"
import {
  computeMatchPaths,
  matchPathTable,
  splitPages,
  writeMatchPathPages,
} from "../src/node/match-paths"
import { store } from "../src/node/redux"
import type { Page } from "../src/node/types"
import { createPageFinder } from "../src/runtime/match-paths"
import { pick } from "../src/runtime/router/utils"

function setPages(pages: Array<[path: string, matchPath?: string]>) {
  freshState()
  const state = store.getState()
  state.pages = new Map(pages.map(([p, matchPath]) => [p, { path: p, matchPath } as Page]))
}

const docs = (count: number, from = 0): Array<[string]> =>
  Array.from({ length: count }, (_, i) => [`/docs/section-${(from + i) % 40}/page-${from + i}/`])

let publicDir: string
beforeEach(() => {
  publicDir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-match-paths-"))
})
afterEach(() => fs.rmSync(publicDir, { recursive: true, force: true }))

const listDir = () => path.join(publicDir, "page-data", "match-paths")
const written = () => (fs.existsSync(listDir()) ? fs.readdirSync(listDir()).sort() : [])

/** the browser's lookup, with the files of `publicDir` */
function finder() {
  const loaded: string[] = []
  const { find, load } = createPageFinder(matchPathTable(), async (name) => {
    loaded.push(name)
    try {
      return JSON.parse(fs.readFileSync(path.join(listDir(), `${name}.json`), "utf8"))
    } catch {
      return null
    }
  })
  return {
    loaded,
    async pageOf(url: string): Promise<string | undefined> {
      let found = find(url)
      while (found.needs) {
        expect(await load(found.needs)).toBe(true)
        found = find(url)
      }
      return found.page
    },
  }
}

const trim = (p: string | undefined) => (p && p !== "/" ? p.replace(/\/$/, "") : p)

/** Gatsby's lookup: ranks the routes and all pages that they match */
function gatsbyPageOf(url: string): string | undefined {
  const routes = computeMatchPaths().map((m) => ({ path: m.matchPath, page: m.path }))
  try {
    return pick(routes, url)?.route.page
  } catch {
    return undefined
  }
}

describe("the table in the app's JavaScript", () => {
  it("has the routes, and a short list of the pages they match", () => {
    setPages([["/"], ["/about/"], ["/app/", "/app/*"], ["/docs/", "/docs/*"], ["/docs/a/"]])
    expect(matchPathTable()).toEqual({
      routes: [
        { path: "/app/*", page: "/app/" },
        { path: "/docs/*", page: "/docs/", covers: true },
      ],
      pages: ["docs/a"],
    })
    writeMatchPathPages(publicDir)
    expect(written()).toEqual([])
  })

  it("does not grow with the number of pages, and stays the same when a page is added", () => {
    const routes: Array<[string, string]> = [["/docs/", "/docs/*"]]
    setPages([...routes, ...docs(2000)])
    const table = matchPathTable()
    expect(table).toEqual({
      routes: [{ path: "/docs/*", page: "/docs/", covers: true }],
      pages: null,
    })
    setPages([...routes, ...docs(5000)])
    expect(matchPathTable()).toEqual(table)
  })

  it("is empty without client-only routes", () => {
    setPages([["/"], ...docs(3000)])
    expect(matchPathTable()).toEqual({ routes: [], pages: [] })
    writeMatchPathPages(publicDir)
    expect(written()).toEqual([])
  })

  it("accepts a page whose path has a malformed %-escape", () => {
    setPages([["/docs/", "/docs/*"], ["/docs/100%/"]])
    expect(matchPathTable().pages).toEqual([])
  })
})

it("does not take a page with a ? in its path for the page before it", () => {
  // (a URL never has it in its pathname: such a page can't be opened, as in Gatsby)
  setPages([["/docs/", "/docs/*"], ["/docs/what?/more/"]])
  expect(matchPathTable().pages).toEqual(["docs/what?/more"])
})

describe("the list in files", () => {
  it("adding a page changes one file and the index", () => {
    setPages([["/docs/", "/docs/*"], ...docs(20_000)])
    writeMatchPathPages(publicDir)
    const before = written()
    expect(before.length).toBeGreaterThan(10)
    setPages([["/docs/", "/docs/*"], ...docs(20_000), ["/docs/section-1/a-new-page/"]])
    writeMatchPathPages(publicDir)
    const after = written()
    expect(after.filter((f) => !before.includes(f))).toHaveLength(1)
    expect(before.filter((f) => !after.includes(f))).toHaveLength(1)
  })

  it("removes its files when the list is short again, and no others", () => {
    setPages([["/docs/", "/docs/*"], ...docs(2000)])
    writeMatchPathPages(publicDir)
    // the page-data of a page /match-paths/
    fs.writeFileSync(path.join(listDir(), "page-data.json"), "{}")
    setPages([["/docs/", "/docs/*"], ...docs(3)])
    writeMatchPathPages(publicDir)
    expect(written()).toEqual(["page-data.json"])
  })

  it("splits the pages in order into files of a limited size", () => {
    const pages = docs(20_000)
      .map(([p]) => p)
      .sort()
    const parts = splitPages(pages)
    expect(parts.flat()).toEqual(pages)
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(2048)
    for (const part of parts.slice(0, -1)) expect(part.length).toBeGreaterThanOrEqual(256)
    expect(splitPages([])).toEqual([])
  })
})

describe("the lookup in the browser", () => {
  const pages: Array<[string, string?]> = [
    ["/"],
    ["/404.html"],
    ["/about/"],
    ["/fallback/", "/*"],
    ["/docs/", "/docs/*"],
    ["/docs/section-3/", "/docs/section-3/:page"],
    ["/docs/section-3/deep/", "/docs/section-3/deep/*rest"],
    ["/app/", "/app/*"],
    ["/exact/", "/docs/section-1/other"],
    ["/docs/über/straße/"],
    ["/docs/no-slash"],
    ["/docs/100%/"],
    ["/docs/:id/pattern/"],
  ]
  const urls = [
    ...pages.map(([p]) => p),
    "",
    "/",
    "//",
    "/x",
    "/x/y/",
    "/about",
    "/docs",
    "/docs//",
    "/docs/x",
    "/docs/x/y",
    "/docs/zzzz/",
    "/docs/!",
    "/docs/section-3/page-3",
    "/docs/section-3/page-nope",
    "/docs/section-3/deep/a/b",
    "/docs/section-1/other/",
    "/docs/section-1/page-1//",
    "/docs/SECTION-1/page-1",
    "/docs/section-1/page-1/more",
    "/docs/section-1/page-1?a=b",
    "/docs/x/pattern",
    "/docs/100%/x",
    "/docs/100%25",
    "/app/",
    "/app/x",
    "/docs/über/x",
    ...docs(60).flatMap(([p]) => [p, p.slice(0, -1), `${p}x`]),
  ]

  for (const [name, count] of [
    ["a short list", 60],
    ["a list in files", 4000],
  ] as const)
    it(`finds the same pages as Gatsby (${name})`, async () => {
      setPages([...pages, ...docs(count)])
      expect(matchPathTable().pages === null).toBe(count === 4000)
      writeMatchPathPages(publicDir)
      const { pageOf } = finder()
      for (const url of urls)
        expect([url, trim(await pageOf(url))]).toEqual([url, trim(gatsbyPageOf(url))])
    })

  it("finds the same pages as Gatsby for random routes, pages and URLs", async () => {
    let seed = 1
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return (seed >>> 8) % n
    }
    const segments = ["a", "b", "c", "A", "ü", "a b", "100%", "a%20b", "x?y", "404.html", "a-b"]
    const randomPath = (from: string[]) =>
      `/${Array.from({ length: random(4) }, () => from[random(from.length)]).join("/")}`
    for (let round = 0; round < 500; round++) {
      const site = new Map<string, string | undefined>()
      for (let i = random(12) + 3; i > 0; i--) {
        const matchPath = `${randomPath([...segments, ":id", ":x"])}${random(2) ? "/*" : ""}`
        // (Gatsby ranks a route with segments after its splat, which match nothing, above pages)
        site.set(randomPath(segments), random(3) ? undefined : matchPath.replace("//", "/"))
      }
      setPages([...site])
      const table = matchPathTable()
      // the list in parts of two pages
      const parts: Record<string, string[]> = {}
      const index: Array<[string, string]> = []
      for (let i = 0; i < table.pages!.length; i += 2) {
        parts[`part-${i}`] = table.pages!.slice(i, i + 2)
        index.push([table.pages![i]!, `part-${i}`])
      }
      const inline = createPageFinder(table, async () => null)
      const inFiles = createPageFinder({ ...table, pages: null }, async (name) =>
        name === "index" ? index : parts[name],
      )
      for (const url of [
        ...site.keys(),
        ...Array.from({ length: 8 }, () => randomPath(segments)),
      ]) {
        const expected = trim(gatsbyPageOf(url))
        let found = inFiles.find(url)
        for (; found.needs; found = inFiles.find(url)) await inFiles.load(found.needs)
        expect([url, trim(found.page), [...site]]).toEqual([url, expected, [...site]])
        expect([url, trim(inline.find(url).page), [...site]]).toEqual([url, expected, [...site]])
      }
    }
  })

  it("is fast for a URL with very many slashes", async () => {
    setPages([["/docs/", "/docs/*"], ["/docs/a/"]])
    const { pageOf } = finder()
    const start = performance.now()
    expect(await pageOf(`/docs/${"/".repeat(200_000)}x`)).toBe("/docs/")
    // (tens of seconds with a regular expression that backtracks)
    expect(performance.now() - start).toBeLessThan(2000)
  })

  it("loads the index and one file for URLs next to each other, each once", async () => {
    setPages([["/docs/", "/docs/*"], ["/app/", "/app/*"], ["/docs/section-1/"], ...docs(20_000)])
    writeMatchPathPages(publicDir)
    const { pageOf, loaded } = finder()
    // not for URLs of routes that match no static page, for the route's own page, or without a route
    expect(await pageOf("/app/x")).toBe("/app/")
    expect(await pageOf("/docs/")).toBe("/docs/")
    expect(await pageOf("/about/")).toBeUndefined()
    expect(loaded).toEqual([])
    await Promise.all(["/docs/section-1/", "/docs/section-1/!", "/docs/section-1"].map(pageOf))
    expect(loaded).toEqual(["index", expect.stringMatching(/^[0-9a-f]{16}$/)])
  })

  it("loads the index again when a file is gone (a new deploy)", async () => {
    setPages([["/docs/", "/docs/*"], ...docs(2000)])
    const files: Record<string, unknown> = { index: [["docs/a", "old"]] }
    const pages = createPageFinder(matchPathTable(), async (name) => files[name] ?? null)
    expect(await pages.load("index")).toBe(true)
    expect(pages.find("/docs/b/")).toEqual({ page: "/docs/", needs: "old" })
    expect(await pages.load("old")).toBe(false)
    expect(pages.find("/docs/b/")).toEqual({ page: "/docs/", needs: "index" })
    files.index = [["docs/a", "new"]]
    files.new = ["docs/a", "docs/b"]
    expect(await pages.load("index")).toBe(true)
    expect(await pages.load("new")).toBe(true)
    expect(pages.find("/docs/b/")).toEqual({ page: "/docs/b" })
    expect(pages.find("/docs/c/")).toEqual({ page: "/docs/" })
  })
})
