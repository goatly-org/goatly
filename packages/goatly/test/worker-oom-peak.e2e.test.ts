import fs from "node:fs"
import path from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import {
  PAGES,
  QUERY_WORKERS,
  SMALL,
  build,
  createSite,
  expectNothingToDoNext,
  field,
  read,
} from "./worker-oom-site"

/**
 * What query workers keep in memory while the bundles are built, and that dropping their caches
 * under memory pressure leaves the output as it is (the site and its env vars:
 * ./worker-oom-site.ts).
 */

describe("peak memory of query workers", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite()
  })

  it("does not keep every result in memory while the bundles are built", () => {
    // 100 pages × 1.28 MB per worker – fine in batches, too much at once
    const r = build(dir, {
      ...QUERY_WORKERS,
      ...SMALL,
      HOG_BIG_RESULT_KB: "1280",
      HOG_SLOW_BUNDLE_MS: "2000",
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toMatch(/out of memory/i)
    expect(field(read(dir, "p5/index.html"), "big")).toBe(1280 * 1024)
  })

  it("renders pages with valid results only after the bundles (large page contexts)", () => {
    const dir = createSite()
    const big = { HOG_CONTEXT_KB: "1024" }
    expect(build(dir, { ...QUERY_WORKERS, ...big }).code).toBe(0)
    // every page's HTML is outdated, one query result: workers that held the other 199 pages
    // (2 MB contexts each) while the bundles are built would run out of memory
    const template = path.join(dir, "src/templates/page.jsx")
    fs.writeFileSync(
      template,
      fs
        .readFileSync(template, "utf8")
        .replace("<h1>Page {pageContext.i}</h1>", "<h1>Seite {pageContext.i}</h1>"),
    )
    const env = { ...QUERY_WORKERS, ...SMALL, ...big, DIRTY_PAGE: "1", HOG_SLOW_BUNDLE_MS: "3000" }
    const r = build(dir, env, { clean: false })
    expect(r.code, r.out).toBe(0)
    // (a pass by recovery doesn't count)
    expect(r.out).not.toMatch(/out of memory/i)
    expect(r.out).toMatch(/\b1 queries/)
    for (let i = 1; i <= PAGES; i++)
      expect(read(dir, `p${i}/index.html`), `/p${i}/`).toContain(`<h1>Seite <!-- -->${i}</h1>`)
    expect(JSON.parse(read(dir, "page-data/p1/page-data.json")).result.pageContext.v).toBe(2)
  })

  it("sends small first batches: large results don't run a worker out of memory", () => {
    const dir = createSite()
    const r = build(dir, { ...QUERY_WORKERS, ...SMALL, HOG_BIG_RESULT_KB: "3072" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toMatch(/out of memory/i)
    expect(field(read(dir, "p5/index.html"), "big")).toBe(3072 * 1024)
  })

  it("dropping caches under memory pressure does not change the output", () => {
    const dir = createSite()
    // (a fixed limit: pages show the heap limit of their thread)
    const env = {
      ...QUERY_WORKERS,
      GOATLY_WORKER_HEAP_MB: "700",
      HOG_SLOW_BUNDLE_MS: "1500",
    }
    expect(build(dir, { ...env, GOATLY_HEAP_GUARD: "off" }).code).toBe(0)
    const snapshot = () =>
      Array.from({ length: PAGES }, (_, i) =>
        [read(dir, `page-data/p${i + 1}/page-data.json`), read(dir, `p${i + 1}/index.html`)].join(
          "\n",
        ),
      ).join("\n")
    const before = snapshot()
    const always = { ...env, GOATLY_HEAP_GUARD: "always" }
    const r = build(dir, always)
    expect(r.code, r.out).toBe(0)
    expect(snapshot()).toBe(before)
    expectNothingToDoNext(dir, always)
  })
})
