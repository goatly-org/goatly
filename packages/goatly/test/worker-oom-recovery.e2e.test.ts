import fs from "node:fs"
import { beforeAll, describe, expect, it } from "vitest"
import {
  PAGES,
  QUERY_WORKERS,
  RENDER_POOL,
  RENDER_THREADS,
  SMALL,
  build,
  createSite,
  expectAllPages,
  expectNothingToDoNext,
  marker,
} from "./worker-oom-site"

/**
 * How a build recovers from workers that run out of memory while they hold results, start or
 * load the SSR bundle, and that it fails (rather than hangs) when a worker can't render at all
 * (the site and its env vars: ./worker-oom-site.ts).
 */

describe("recovering from a worker that ran out of memory", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite()
  })

  it.each([
    // p150 is queried while the worker holds p1-50 (queried, waiting for the bundles)
    ["a page query, with results buffered before the render job", { HOG_QUERY: "150" }],
    // p20 is rendered while the worker renders what it buffered (after the bundles)
    ["rendering buffered results", { HOG_RENDER: "20" }],
  ])(
    "query workers: rebuilds exactly the lost pages after running out of memory in %s",
    (name, hog) => {
      const once = marker(dir, name.replace(/\W+/g, "-"))
      const env = { ...QUERY_WORKERS, ...SMALL, ...hog, HOG_SLOW_BUNDLE_MS: "3000", HOG_ONCE: once }
      const r = build(dir, env)
      expect(r.code, r.out).toBe(0)
      expect(fs.existsSync(once)).toBe(true)
      expect(r.out).toMatch(/out of memory/)
      // every query and page counted once (retried pages replace their earlier records)
      expect(r.out).toMatch(/run page queries - [\d.]+s \(\d+%\) - 200 queries/)
      expect(r.out).toMatch(/build static HTML for pages - [\d.]+s \(\d+%\) - 200 pages/)
      expectAllPages(dir)
      expectNothingToDoNext(dir, env)
    },
  )

  it("replaces a query worker that ran out of memory while starting", () => {
    // both workers of the first generation run out of memory before any page is handed out
    const env = {
      ...QUERY_WORKERS,
      ...SMALL,
      HOG_STARTUP: "2",
      HOG_STARTUP_MARKER: marker(dir, "startup"),
    }
    const r = build(dir, env)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/ran out of memory .*while starting/)
    expectAllPages(dir)
  })

  it("builds the pages in the main thread when no query worker can start", () => {
    const env = {
      ...QUERY_WORKERS,
      ...SMALL,
      HOG_STARTUP: "1000",
      HOG_STARTUP_MARKER: marker(dir, "startup-all"),
    }
    const r = build(dir, env)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/in the main thread/)
    expectAllPages(dir)
    expectNothingToDoNext(dir, { ...QUERY_WORKERS, ...SMALL })
  })

  it("render pool: running out of memory while loading the SSR bundle costs no page a try", () => {
    // (both workers: none renders a page before the replacements)
    const env = { ...RENDER_POOL, ...SMALL, HOG_LOAD: "2", HOG_LOAD_MARKER: marker(dir, "load") }
    const r = build(dir, env)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(
      /render worker ran out of memory \(heap limit 256 MB\) while loading the SSR bundle/,
    )
    expect(r.out).not.toMatch(/while rendering/)
    expectAllPages(dir)
  })

  it("render pool: names the page when the last worker runs out of memory with it", () => {
    // 5 workers run out of memory while loading the SSR bundle (5 of the 6 replacements), then
    // /p200/ on every try: the last try has no worker left – the error still names the page
    const env = {
      ...RENDER_POOL,
      ...SMALL,
      HOG_LOAD: "5",
      HOG_LOAD_MARKER: marker(dir, "load-last"),
      HOG_RENDER: "200",
      HOG_MB: "1200",
    }
    const r = build(dir, env)
    expect(r.code, r.out).toBe(1)
    expect(r.out).toMatch(/The page "\/p200\/" ran out of memory while it was rendered/)
  })

  it("render pool: fails when a worker throws while it has no batch", () => {
    const r = build(dir, { ...RENDER_POOL, BOOM_AFTER_LOAD: marker(dir, "boom") })
    expect(r.code, r.out).toBe(1)
    expect(r.out).toMatch(/boom after loading/)
  })

  it.each([
    ["query workers", QUERY_WORKERS],
    ["query workers' render threads", RENDER_THREADS],
  ])("%s: every page fails when the renderer can't be loaded", (_, mode) => {
    const r = build(dir, { ...mode, FAIL_LOAD: "1" })
    expect(r.code, r.out).toBe(1)
    expect(r.out).toMatch(/the SSR bundle failed to load on purpose/)
    expect(r.out).toMatch(new RegExp(`Building static HTML failed for ${PAGES} page\\(s\\)`))
  })

  it("query workers' render threads: running out of memory while loading the SSR bundle costs no page a try", () => {
    const env = {
      ...RENDER_THREADS,
      ...SMALL,
      HOG_LOAD: "2",
      HOG_LOAD_MARKER: marker(dir, "load-thread"),
    }
    const r = build(dir, env)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(
      /The render thread of a query worker ran out of memory \(heap limit 256 MB\)/,
    )
    expect(r.out).not.toMatch(/while building/)
    expectAllPages(dir)
  })

  it("query workers' render threads: fails (no hang) when the thread exits without an error", () => {
    const t = Date.now()
    const r = build(dir, { ...RENDER_THREADS, HOG_EXIT: "5" })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/render thread exited with code 0/)
    expect(r.out).toMatch(/\/p5\//)
    expect(Date.now() - t).toBeLessThan(30_000)
  })

  it("render pool: fails (no hang) when a render worker exits without an error", () => {
    const t = Date.now()
    const r = build(dir, { ...RENDER_POOL, HOG_EXIT: "5" })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/exited with code 0/)
    expect(r.out).toMatch(/\/p5\//)
    expect(Date.now() - t).toBeLessThan(30_000)
  })
})
