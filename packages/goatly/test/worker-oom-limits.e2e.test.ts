import { beforeAll, describe, expect, it } from "vitest"
import { execFile } from "./exec"
import {
  PAGES,
  QUERY_WORKERS,
  RENDER_POOL,
  RENDER_THREADS,
  RENDER_THREADS_LATER,
  SMALL,
  build,
  cleanEnv,
  createSite,
  expectAllPages,
  expectNothingToDoNext,
  field,
  read,
} from "./worker-oom-site"

/**
 * The heap limits of worker threads, one allocation that is larger than a worker's heap, and the
 * page files of every kind of worker (the site and its env vars: ./worker-oom-site.ts).
 */

/** heap limit (MB) Node gives a worker thread without resourceLimits on this machine */
const nodeDefaultWorkerLimit = Number(
  execFile(
    process.execPath,
    [
      "-e",
      `const { Worker } = require("node:worker_threads")
       new Worker("require('node:worker_threads').parentPort.postMessage(require('node:v8').getHeapStatistics().heap_size_limit)", { eval: true })
         .once("message", (m) => { console.log(Math.round(m / 1048576)); process.exit(0) })`,
    ],
    { env: cleanEnv() },
  ).trim(),
)

/**
 * heap limit (MB) of a worker thread with this old generation limit: V8 adds its young generation
 * (48 MB with Node 22, 192 MB with Node 24)
 */
function workerLimitFor(oldMb: number) {
  const script = `const { Worker } = require("node:worker_threads")
    new Worker("require('node:worker_threads').parentPort.postMessage(require('node:v8').getHeapStatistics().heap_size_limit)", { eval: true, resourceLimits: { maxOldGenerationSizeMb: ${oldMb} } })
      .once("message", (m) => { console.log(Math.round(m / 1048576)); process.exit(0) })`
  return Number(execFile(process.execPath, ["-e", script], { env: cleanEnv() }).trim())
}

describe("worker heap limits", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite()
  })

  it.each([
    ["query workers", QUERY_WORKERS],
    ["render workers", RENDER_POOL],
  ])("%s get at least Node's default heap limit when the user set none", (_, mode) => {
    const r = build(dir, mode)
    expect(r.code, r.out).toBe(0)
    const html = read(dir, "p5/index.html")
    expect(field(html, "render-heap-limit")).toBeGreaterThanOrEqual(nodeDefaultWorkerLimit)
    expect(field(html, "query-heap-limit")).toBeGreaterThanOrEqual(nodeDefaultWorkerLimit)
  })

  it.each([
    ["query workers", QUERY_WORKERS],
    ["render workers", RENDER_POOL],
  ])("%s follow the user's --max-old-space-size (NODE_OPTIONS)", (_, mode) => {
    const r = build(dir, { ...mode, NODE_OPTIONS: "--max-old-space-size=3000" })
    expect(r.code, r.out).toBe(0)
    const html = read(dir, "p5/index.html")
    const expected = workerLimitFor(3000)
    for (const id of ["render-heap-limit", "query-heap-limit"])
      expect(field(html, id)).toBe(expected)
  })

  it.each([
    ["query workers", QUERY_WORKERS],
    ["render workers", RENDER_POOL],
  ])("%s use GOATLY_WORKER_HEAP_MB", (_, mode) => {
    const r = build(dir, { ...mode, GOATLY_WORKER_HEAP_MB: "700" })
    expect(r.code, r.out).toBe(0)
    expect(field(read(dir, "p5/index.html"), "render-heap-limit")).toBe(workerLimitFor(700))
  })

  it.each([
    ["from the start", RENDER_THREADS],
    ["started when the worker's heap has grown", RENDER_THREADS_LATER],
  ])(
    "query workers' render threads (%s) get what the worker's heap leaves of its limit",
    (_, mode) => {
      const r = build(dir, { ...mode, GOATLY_WORKER_HEAP_MB: "700", GOATLY_VERBOSE: "1" })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toMatch(/query worker \d renders in a thread of its own/)
      const html = read(dir, "p5/index.html")
      // the page was rendered in another thread than its query ran in, with a lower limit – the two
      // heaps together stay within the worker's
      expect(field(html, "query-heap-limit")).toBe(workerLimitFor(700))
      expect(field(html, "render-heap-limit")).toBeLessThan(workerLimitFor(700))
      expect(field(html, "render-heap-limit")).toBeGreaterThanOrEqual(workerLimitFor(256))
      expectAllPages(dir)
    },
  )
})

describe("writing the pages on a disk that is slow to write to", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite()
  })

  // (GOATLY_PAGE_WRITES=overlap: the files of several pages are written at a time, as when the
  // writer finds the disk slow)
  it.each([
    ["query workers", QUERY_WORKERS],
    ["query workers' render threads", RENDER_THREADS],
    ["render workers", RENDER_POOL],
    ["the main thread", { GOATLY_RENDER_WORKERS: "1" }],
  ])("%s write every page, and the next build finds them", (_, mode) => {
    const env = { ...mode, GOATLY_PAGE_WRITES: "overlap" }
    const r = build(dir, env)
    expect(r.code, r.out).toBe(0)
    expectAllPages(dir)
    for (const i of [1, 77, PAGES])
      expect(
        JSON.parse(read(dir, `page-data/p${i}/page-data.json`)).result.pageContext.i,
        `/p${i}/`,
      ).toBe(i)
    expectNothingToDoNext(dir, env)
  })
})

describe("one allocation larger than the worker's heap (V8 aborts the process)", () => {
  it("can't be recovered from, but the bin says what to change", () => {
    const dir = createSite()
    const r = build(dir, { ...QUERY_WORKERS, ...SMALL, HOG_ABORT: "5", HOG_MB: "400" })
    // the whole build dies with SIGABRT, from a worker thread
    expect(String(r.signal ?? r.code)).toMatch(/SIGABRT|134/)
    expect(r.out).toMatch(/FATAL ERROR: .*JavaScript heap out of memory/)
    expect(r.out).toMatch(/The build was aborted.*GOATLY_WORKER_HEAP_MB/s)
  })
})

describe.runIf(process.env.GOATLY_HEAVY_TESTS)("default limits (heavy: ~2 GB, ~4 s)", () => {
  it("a page that needs 1.7 GB renders in a query worker when the user set no limit", () => {
    // Node's default worker limit here is ~2 GB and the main thread gets 75% of the memory
    const dir = createSite()
    const r = build(dir, { ...QUERY_WORKERS, HOG_RENDER: "5", HOG_MB: "1700" })
    expect(r.code, r.out).toBe(0)
    expect(field(read(dir, "p5/index.html"), "hogged")).toBe(1700)
  })
})
