import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, expect } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * The site and the builds of the worker-oom-*.e2e tests: worker threads that run out of memory
 * (ERR_WORKER_OUT_OF_MEMORY, "Worker terminated due to reaching memory limit: JS heap out of
 * memory"), their heap limits, and how a build recovers. The tests are in several files, by what
 * they test, so that the files run at the same time: every test runs one to three builds, and in
 * one file they would take twice as long as any other test file.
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
export const PAGES = 200 // > IN_PROCESS_THRESHOLD (150): rendered in worker threads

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
/** a new site (removed after the tests of the file) */
export function createSite(): string {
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

/** env of the test run without settings that would change heap limits or the build path */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (key.startsWith("GOATLY_") || key.startsWith("HOG_")) delete env[key]
  delete env.NODE_OPTIONS
  return env
}

interface Build {
  code: number | null
  signal: NodeJS.Signals | null
  out: string
}
export function build(dir: string, env: Record<string, string> = {}, { clean = true } = {}): Build {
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
export const read = (dir: string, p: string) => fs.readFileSync(path.join(dir, "public", p), "utf8")
export const field = (html: string, id: string) =>
  Number(new RegExp(`<p id="${id}">(?:<!-- -->)?(\\d+)`).exec(html)?.[1])
export const marker = (dir: string, name: string) => path.join(dir, `${name}.marker`)

/** every page was written, with its own content */
export function expectAllPages(dir: string) {
  for (let i = 1; i <= PAGES; i++)
    expect(read(dir, `p${i}/index.html`), `/p${i}/`).toContain(`<h1>Page <!-- -->${i}</h1>`)
  expect(JSON.parse(read(dir, "page-data/p5/page-data.json")).result.pageContext.i).toBe(5)
}
/** the next build trusts every page: the recovered build saved complete incremental state */
export function expectNothingToDoNext(dir: string, env: Record<string, string>) {
  // (without slow bundles: with no query to run, workers have nothing to buffer while they wait)
  const { HOG_SLOW_BUNDLE_MS: _, ...nextEnv } = env
  const next = build(dir, nextEnv, { clean: false })
  expect(next.code, next.out).toBe(0)
  expect(next.out).toMatch(/run page queries - [\d.]+s - 0\/0/)
  expect(next.out).toMatch(new RegExp(`build static HTML for pages .* ${PAGES} unchanged`))
}

// query workers (and their HTML) even for this small site, two of them on any machine
export const QUERY_WORKERS = {
  GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
  GOATLY_RENDER_WORKERS: "2",
}
// …each rendering in a thread of its own, as query workers with large heaps do (here: any) –
// from the start, or (as when the heap grows) once the worker loaded the renderer itself
export const RENDER_THREADS = { ...QUERY_WORKERS, GOATLY_RENDER_THREAD: "on" }
export const RENDER_THREADS_LATER = { ...QUERY_WORKERS, GOATLY_RENDER_THREAD: "later" }
// queries in the main thread, HTML in a pool of two render workers
export const RENDER_POOL = { GOATLY_PARALLEL_QUERIES: "false", GOATLY_RENDER_WORKERS: "2" }
// a small starting heap limit for workers: running out of it costs ~300 MB, not ~2 GB
export const SMALL = { GOATLY_WORKER_HEAP_MB: "256" }
