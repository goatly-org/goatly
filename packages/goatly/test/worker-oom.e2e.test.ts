import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * Worker threads that run out of memory (ERR_WORKER_OUT_OF_MEMORY, "Worker terminated due to
 * reaching memory limit: JS heap out of memory"): their heap limits, and how a build recovers.
 *
 * A small site whose page /p5/ can be made to allocate – while it is server-rendered or while its
 * page query runs – controlled by env vars of the build, so one site serves every test:
 *   HOG_RENDER=<i> / HOG_QUERY=<i>  /p<i>/ allocates HOG_MB MB (default: until the heap is full)
 *   HOG_ONCE=<file>                 only while <file> doesn't exist (it is created first): the first
 *                                   attempt runs out of memory, a retry renders normally
 *   HOG_ABORT=<i>                   /p<i>/ flattens one HOG_MB MB old-space string (V8 aborts the
 *                                   whole process when that doesn't fit, exit 134)
 *   HOG_BIG_RESULT_KB=<n>           every page query returns an n KB string
 *   HOG_SLOW_BUNDLE_MS=<n>          the Vite builds take n ms longer (query workers buffer results)
 *   HOG_EXIT=<i>                    /p<i>/ calls process.exit(0) while it is server-rendered
 *   HOG_CONTEXT_KB=<n>              every page has an n KB page context (two-byte characters)
 *   DIRTY_PAGE=<i>                  /p<i>/ gets another context (an incremental build runs 1 query)
 *   HOG_STARTUP=<n>                 the first n query workers run out of memory while starting
 *   HOG_LOAD=<n>                    the first n workers to load the SSR bundle run out of memory
 *   BOOM_AFTER_LOAD=<file>          the first worker to load the SSR bundle throws right after it
 *   FAIL_LOAD=1                     loading the SSR bundle in a worker fails
 * Every page shows the heap limit of the thread that ran its query and of the one that rendered it.
 * The builds use small heap limits (256 MB): running out of one costs ~300 MB, not ~2 GB.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const PAGES = 200 // > IN_PROCESS_THRESHOLD (150): rendered in worker threads

const hogSource = `
function hog(label) {
  const env = globalThis.process?.env ?? {}
  if (env.HOG_ONCE) {
    const fs = globalThis.process.getBuiltinModule("node:fs")
    if (fs.existsSync(env.HOG_ONCE)) return 0
    fs.writeFileSync(env.HOG_ONCE, label)
  }
  const mb = Number(env.HOG_MB) || Infinity
  console.error("[hog] " + label + " allocating " + mb + " MB")
  const keep = []
  for (let i = 0; i < mb; i++) keep.push(new Array(131072).fill(i)) // 1 MB each
  return keep.length
}
function hogAbort(label, mb) {
  const v8 = globalThis.process.getBuiltinModule("node:v8")
  const vm = globalThis.process.getBuiltinModule("node:vm")
  console.error("[hog] " + label + " flattening a " + mb + " MB string")
  const part = "a".repeat(1024 * 1024)
  let c = ""
  for (let i = 0; i < mb; i++) c += part + i
  v8.setFlagsFromString("--expose-gc")
  const gc = vm.runInNewContext("gc")
  gc(); gc()
  return globalThis.process.getBuiltinModule("node:buffer").Buffer.byteLength(c)
}
const heapLimitMb = () =>
  Math.round(globalThis.process.getBuiltinModule("node:v8").getHeapStatistics().heap_size_limit / 1048576)
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "worker-oom-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "Worker OOM" }, trailingSlash: "always" }\n`,
  "gatsby-node.mjs": `import path from "node:path"
${hogSource}
export const onPluginInit = async () => {
  const { isMainThread } = await import("node:worker_threads")
  // the first HOG_STARTUP query workers to start run out of memory while starting
  if (!isMainThread && process.env.HOG_STARTUP) {
    const fs = await import("node:fs")
    for (let n = 1; n <= Number(process.env.HOG_STARTUP); n++) {
      try {
        fs.writeFileSync(process.env.HOG_STARTUP_MARKER + "-" + n, "", { flag: "wx" })
        hog("query worker start-up " + n)
        return
      } catch {}
    }
  }
}
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes(\`type Query { hog(i: Int!): Int, big(i: Int!): String, queryHeapLimit: Int }\`)
}
export const createResolvers = ({ createResolvers }) => {
  createResolvers({
    Query: {
      hog: { resolve: (_, { i }) => (String(i) === process.env.HOG_QUERY ? hog("query /p" + i + "/") : 0) },
      big: { resolve: (_, { i }) => String(i % 10).repeat((Number(process.env.HOG_BIG_RESULT_KB) || 0) * 1024) },
      queryHeapLimit: { resolve: () => heapLimitMb() },
    },
  })
}
export const onCreateViteConfig = () => {
  const ms = Number(process.env.HOG_SLOW_BUNDLE_MS) || 0
  if (ms) return { plugins: [{ name: "slow-bundle", buildEnd: () => new Promise((r) => setTimeout(r, ms)) }] }
}
export const createPages = ({ actions }) => {
  for (let i = 1; i <= ${PAGES}; i++)
    actions.createPage({
      path: "/p" + i + "/",
      component: path.resolve("src/templates/page.jsx"),
      context: {
        i,
        ...(String(i) === process.env.DIRTY_PAGE ? { v: 2 } : {}),
        ...(Number(process.env.HOG_CONTEXT_KB)
          ? { blob: "\\u201c" + String(i % 10).repeat(Number(process.env.HOG_CONTEXT_KB) * 1024) }
          : {}),
      },
    })
}
`,
  // (part of the SSR bundle's entry: runs when a worker loads the bundle – page modules load lazily)
  "gatsby-ssr.mjs": `${hogSource}
{
  const env = globalThis.process?.env ?? {}
  const inWorker = typeof window === "undefined" && !globalThis.process.getBuiltinModule("node:worker_threads").isMainThread
  const first = (file) => {
    try {
      globalThis.process.getBuiltinModule("node:fs").writeFileSync(file, "", { flag: "wx" })
      return true
    } catch {
      return false
    }
  }
  if (inWorker && env.HOG_LOAD)
    for (let n = 1; n <= Number(env.HOG_LOAD); n++)
      if (first(env.HOG_LOAD_MARKER + "-" + n)) {
        hog("load the SSR bundle " + n)
        break
      }
  if (inWorker && env.BOOM_AFTER_LOAD && first(env.BOOM_AFTER_LOAD))
    setTimeout(() => { throw new Error("boom after loading") }, 0)
  if (inWorker && env.FAIL_LOAD) throw new Error("the SSR bundle failed to load on purpose")
}
export const onRenderBody = () => {}
`,
  "src/templates/page.jsx": `import { graphql } from "gatsby"
${hogSource}
export default function Page({ data, pageContext }) {
  const env = globalThis.process?.env ?? {}
  const ssr = typeof window === "undefined"
  let hogged = 0
  if (ssr && String(pageContext.i) === env.HOG_RENDER) hogged = hog("render /p" + pageContext.i + "/")
  if (ssr && String(pageContext.i) === env.HOG_EXIT) globalThis.process.exit(0)
  if (ssr && String(pageContext.i) === env.HOG_ABORT) hogged = hogAbort("render /p" + pageContext.i + "/", Number(env.HOG_MB) || 400)
  return (
    <main>
      <h1>Page {pageContext.i}</h1>
      <p id="hog">{data.hog}</p>
      <p id="hogged">{hogged}</p>
      <p id="big">{data.big.length}</p>
      <p id="query-heap-limit">{data.queryHeapLimit}</p>
      <p id="render-heap-limit">{ssr ? heapLimitMb() : ""}</p>
    </main>
  )
}
export const query = graphql\`
  query Page($i: Int!) { hog(i: $i) big(i: $i) queryHeapLimit }
\`
`,
}

const sites: string[] = []
function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-worker-oom-"))
  sites.push(dir)
  fs.symlinkSync(
    fs.realpathSync(path.join(pkgDir, "test/fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}
afterAll(() => {
  for (const dir of sites) removeSite(dir)
})
/**
 * kept in the builds' environment: `GOATLY_SHARED_QUEUE=1 pnpm vitest run <this file>` runs these
 * tests with the shared work queue (an experiment, docs/experiments-wasm-scheduling.md)
 */
const SHARED_QUEUE = "GOATLY_SHARED_QUEUE"

/** env of the test run without settings that would change heap limits or the build path */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if ((key.startsWith("GOATLY_") && key !== SHARED_QUEUE) || key.startsWith("HOG_"))
      delete env[key]
  delete env.NODE_OPTIONS
  return env
}

interface Build {
  code: number | null
  signal: NodeJS.Signals | null
  out: string
}
function build(dir: string, env: Record<string, string> = {}, { clean = true } = {}): Build {
  if (clean) {
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
  }
  const r = spawnSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...cleanEnv(), CI: "1", ...env },
    maxBuffer: 64 * 1024 * 1024,
  })
  return { code: r.status, signal: r.signal, out: `${r.stdout}${r.stderr}` }
}
const read = (dir: string, p: string) => fs.readFileSync(path.join(dir, "public", p), "utf8")
const field = (html: string, id: string) =>
  Number(new RegExp(`<p id="${id}">(?:<!-- -->)?(\\d+)`).exec(html)?.[1])
const marker = (dir: string, name: string) => path.join(dir, `${name}.marker`)

/** every page was written, with its own content */
function expectAllPages(dir: string) {
  for (let i = 1; i <= PAGES; i++)
    expect(read(dir, `p${i}/index.html`), `/p${i}/`).toContain(`<h1>Page <!-- -->${i}</h1>`)
  expect(JSON.parse(read(dir, "page-data/p5/page-data.json")).result.pageContext.i).toBe(5)
}
/** the next build trusts every page: the recovered build saved complete incremental state */
function expectNothingToDoNext(dir: string, env: Record<string, string>) {
  const next = build(dir, env, { clean: false })
  expect(next.code, next.out).toBe(0)
  expect(next.out).toMatch(/run page queries - [\d.]+s - 0\/0/)
  expect(next.out).toMatch(new RegExp(`build static HTML for pages .* ${PAGES} unchanged`))
}

// query workers (and their HTML) even for this small site, two of them on any machine
const QUERY_WORKERS = {
  GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
  GOATLY_RENDER_WORKERS: "2",
}
// …each rendering in a thread of its own, as query workers with large heaps do (here: any) –
// from the start, or (as when the heap grows) once the worker loaded the renderer itself
const RENDER_THREADS = { ...QUERY_WORKERS, GOATLY_RENDER_THREAD: "on" }
const RENDER_THREADS_LATER = { ...QUERY_WORKERS, GOATLY_RENDER_THREAD: "later" }
// queries in the main thread, HTML in a pool of two render workers
const RENDER_POOL = { GOATLY_PARALLEL_QUERIES: "false", GOATLY_RENDER_WORKERS: "2" }
// a small starting heap limit for workers: running out of it costs ~300 MB, not ~2 GB
const SMALL = { GOATLY_WORKER_HEAP_MB: "256" }

/** heap limit (MB) Node gives a worker thread without resourceLimits on this machine */
const nodeDefaultWorkerLimit = Number(
  execFileSync(
    process.execPath,
    [
      "-e",
      `const { Worker } = require("node:worker_threads")
       new Worker("require('node:worker_threads').parentPort.postMessage(require('node:v8').getHeapStatistics().heap_size_limit)", { eval: true })
         .once("message", (m) => { console.log(Math.round(m / 1048576)); process.exit(0) })`,
    ],
    { encoding: "utf8", env: cleanEnv() },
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
  return Number(
    execFileSync(process.execPath, ["-e", script], { encoding: "utf8", env: cleanEnv() }).trim(),
  )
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
