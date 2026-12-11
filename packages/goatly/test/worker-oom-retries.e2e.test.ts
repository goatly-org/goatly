import fs from "node:fs"
import { beforeAll, describe, expect, it } from "vitest"
import {
  QUERY_WORKERS,
  RENDER_POOL,
  RENDER_THREADS,
  RENDER_THREADS_LATER,
  SMALL,
  build,
  createSite,
  expectAllPages,
  expectNothingToDoNext,
  field,
  marker,
  read,
} from "./worker-oom-site"

/**
 * A page that runs a worker out of memory is built again: by a new worker, with more memory when
 * the user set no limit, and the build fails when no attempt has enough. The other ways to recover
 * are in worker-oom-recovery.e2e.test.ts (the site and its env vars: ./worker-oom-site.ts).
 */

describe("recovering from a worker that ran out of memory", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite()
  })

  it.each([
    ["while rendering in a query worker", { ...QUERY_WORKERS, HOG_RENDER: "5" }],
    ["while rendering in a query worker's render thread", { ...RENDER_THREADS, HOG_RENDER: "5" }],
    [
      "while rendering in a render thread that was started later",
      { ...RENDER_THREADS_LATER, HOG_RENDER: "5" },
    ],
    ["while running a page query in a query worker", { ...QUERY_WORKERS, HOG_QUERY: "5" }],
    ["while rendering in a render worker", { ...RENDER_POOL, HOG_RENDER: "5", HOG_MB: "400" }],
  ])("retries the pages of a worker that ran out of memory %s", (name, mode) => {
    const once = marker(dir, name.replace(/\W+/g, "-"))
    const env = { ...mode, ...SMALL, HOG_ONCE: once }
    const r = build(dir, env)
    expect(r.code, r.out).toBe(0)
    // the first attempt allocated (and ran out of memory: reported, not silent)
    expect(fs.existsSync(once)).toBe(true)
    expect(r.out).toMatch(/\[hog\] (render|query) \/p5\//)
    expect(r.out).toMatch(/out of memory/i)
    expectAllPages(dir)
    expectNothingToDoNext(dir, env)
  })

  it.each([
    ["query workers", QUERY_WORKERS],
    ["query workers' render threads", RENDER_THREADS],
    ["render workers", RENDER_POOL],
  ])(
    "%s: retries with more memory: a page that needs more than the first limit still renders",
    (_, mode) => {
      // 400 MB > the starting limit of 256 MB (an internal knob, not a user limit: the retry may use more)
      const r = build(dir, {
        ...mode,
        GOATLY_WORKER_HEAP_START_MB: "256",
        HOG_RENDER: "5",
        HOG_MB: "400",
      })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toMatch(/heap limit of 512 MB/)
      expect(field(read(dir, "p5/index.html"), "hogged")).toBe(400)
      expectAllPages(dir)
    },
  )

  it.each([
    ["query workers", QUERY_WORKERS],
    ["query workers' render threads", RENDER_THREADS],
    ["render workers", RENDER_POOL],
  ])(
    "%s: fails with a clear error when the page runs out of memory on every attempt",
    (_, mode) => {
      // GOATLY_WORKER_HEAP_MB is the user's limit: retries keep it
      const r = build(dir, { ...mode, ...SMALL, HOG_RENDER: "5", HOG_MB: "1200" })
      expect(r.code).toBe(1)
      expect(r.out).toMatch(/"\/p5\/".*ran out of memory/)
      expect(r.out).toMatch(/GOATLY_WORKER_HEAP_MB/)
    },
    60_000,
  )
})
