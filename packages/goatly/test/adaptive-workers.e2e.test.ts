import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * The adaptive pool of query workers: their number and budgets follow the free memory. The memory
 * is simulated (GOATLY_TEST_MEMORY: the capacity – free plus the build's own – by pages
 * queried), the governor runs ten times as fast (GOATLY_GOVERNOR_TIME_SCALE), every page
 * query takes a few milliseconds of CPU (QUERY_MS) and appends its page to a file (QUERY_LOG):
 * a page built again shows up twice. EXTRA_NODES creates that many nodes no page query reads (the
 * estimate of what a worker takes counts them), QUERY_EXTRA makes createPages sort them (the main
 * thread's engine then holds them, and the estimate is what that took).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const PAGES = 600

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "adaptive-workers-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "Adaptive" }, trailingSlash: "always" }\n`,
  "gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
export const sourceNodes = ({ actions }) => {
  for (let i = 0; i < (Number(process.env.EXTRA_NODES) || 0); i++)
    actions.createNode({ id: "extra-" + i, n: i, internal: { type: "Extra", contentDigest: "d" + i } })
}
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes(\`type Query { slow(i: Int!): Int }\`)
}
export const createResolvers = ({ createResolvers }) => {
  createResolvers({
    Query: {
      slow: {
        resolve: (_, { i }) => {
          const until = performance.now() + (Number(process.env.QUERY_MS) || 0)
          while (performance.now() < until);
          if (process.env.QUERY_LOG) fs.appendFileSync(process.env.QUERY_LOG, i + "\\n")
          return i
        },
      },
    },
  })
}
export const createPages = async ({ actions, graphql }) => {
  if (process.env.QUERY_EXTRA) await graphql("{ allExtra(sort: { n: ASC }, limit: 1) { nodes { id } } }")
  for (let i = 1; i <= ${PAGES}; i++)
    actions.createPage({ path: "/p" + i + "/", component: path.resolve("src/templates/page.jsx"), context: { i } })
}
`,
  "src/templates/page.jsx": `import { graphql } from "gatsby"
export default function Page({ data }) {
  return <main><h1>Page {data.slow}</h1></main>
}
export const query = graphql\`
  query Page($i: Int!) { slow(i: $i) }
\`
`,
}

const sites: string[] = []
function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-adaptive-"))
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

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("GOATLY_")) delete env[key]
  delete env.NODE_OPTIONS
  return env
}

function build(dir: string, env: Record<string, string>, { clean = true } = {}) {
  if (clean) {
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
  }
  const log = path.join(dir, "queries.log")
  const trace = path.join(dir, "governor.csv")
  fs.rmSync(log, { force: true })
  fs.rmSync(trace, { force: true })
  const r = spawnSync(process.execPath, [bin, "build", "--verbose"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...cleanEnv(),
      CI: "1",
      GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
      GOATLY_RENDER_WORKERS: "3",
      GOATLY_GOVERNOR_TIME_SCALE: "0.05",
      GOATLY_GOVERNOR_TRACE: trace,
      GOATLY_MEMORY_RESERVE_MB: "1000",
      QUERY_MS: "6",
      QUERY_LOG: log,
      ...env,
    },
    maxBuffer: 64 * 1024 * 1024,
  })
  const queried = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(Number)
    : []
  const rows = fs.existsSync(trace)
    ? fs
        .readFileSync(trace, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(","))
    : []
  // (columns: t, avail, own, capacity, limit, fall rate, reserve, pool, need, workers, zone, …)
  const counts = rows.map((r) => Number(r[9]))
  return {
    code: r.status,
    out: `${r.stdout}${r.stderr}`,
    queried,
    counts,
    zones: rows.map((r) => r[10]),
    trace: describeTrace(rows, queried.length),
  }
}

/**
 * The governor's trace for a failure message: the samples around each change of the capacity
 * (where the simulated memory drops or frees up) and the last ones, so that a run where the
 * governor didn't react (e.g. on a slow CI machine) shows what it saw.
 */
function describeTrace(rows: string[][], queried: number): string {
  const header = "t, avail, own, capacity, limit, fall rate, reserve, pool, need, workers, zone"
  const keep = new Set<number>()
  rows.forEach((row, i) => {
    if (i === 0 || row[3] !== rows[i - 1]![3])
      for (let j = Math.max(0, i - 2); j <= Math.min(rows.length - 1, i + 4); j++) keep.add(j)
  })
  for (let j = Math.max(0, rows.length - 3); j < rows.length; j++) keep.add(j)
  const lines = [...keep]
    .sort((a, b) => a - b)
    .map((i) => `#${i}: ${rows[i]!.slice(0, 11).join(", ")}`)
  return `${rows.length} samples, ${queried} queries run\n${header}\n${lines.join("\n")}`
}

function expectAllPages(dir: string) {
  for (let i = 1; i <= PAGES; i++)
    expect(
      fs.readFileSync(path.join(dir, "public", `p${i}/index.html`), "utf8"),
      `/p${i}/`,
    ).toContain(`<h1>Page <!-- -->${i}</h1>`)
}

/** the build's own memory (MB) while it plans its workers */
function ownMemoryMb(dir: string): number {
  const r = build(dir, { GOATLY_TEST_MEMORY: "0:64000" })
  expect(r.code, r.out).toBe(0)
  const own = Number(/this build uses (\d+) MB/.exec(r.out)?.[1])
  expect(own).toBeGreaterThan(0)
  return own
}

describe("adaptive query workers", () => {
  const dir = createSite()
  let own = 0

  it("start as many workers as fit, and keep them while memory is free", () => {
    own = ownMemoryMb(dir)
    const r = build(dir, { GOATLY_TEST_MEMORY: "0:64000" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/query workers follow the free memory: 3 of at most 3 to start/)
    expect(Math.min(...r.counts), r.trace).toBe(3)
    expect(r.out, r.trace).not.toMatch(/stopped a query worker/)
    expect(new Set(r.queried).size).toBe(PAGES)
    expectAllPages(dir)
  })

  it("stop workers when memory runs out, and build every page once more at most", () => {
    // (at page 150 only 1.9 GB more than the build uses: red with a reserve of 1 GB)
    const r = build(dir, { GOATLY_TEST_MEMORY: `0:64000,150:${own + 1900}` })
    expect(r.code, r.out).toBe(0)
    expect(Math.min(...r.counts.slice(5)), r.trace).toBeLessThan(3)
    expect(r.zones, r.trace).toContain("red")
    expect(r.out, r.trace).not.toMatch(/ran out of memory/)
    // every page, those of stopped workers again: no page fails for memory others took
    expect(new Set(r.queried).size).toBe(PAGES)
    expectAllPages(dir)
    // the incremental state is complete
    const next = build(dir, { GOATLY_TEST_MEMORY: "0:64000" }, { clean: false })
    expect(next.code, next.out).toBe(0)
    expect(next.queried).toHaveLength(0)
  })

  it("start with one worker and add more once they fit", () => {
    // (planning: no room for a worker by the estimate next to twice the reserve of 1000 MB and
    // the main thread's room of 512 MB, so one starts; the others follow once the first one's
    // pages show what a worker needs, or when memory frees up)
    const r = build(dir, { GOATLY_TEST_MEMORY: `0:${own + 2470},40:64000`, QUERY_MS: "12" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/query workers follow the free memory: 1 of at most 3 to start/)
    expect(r.out).toMatch(/more start once they fit by what the first one needs/)
    expect(r.counts[0], r.trace).toBe(1)
    expect(Math.max(...r.counts), r.trace).toBeGreaterThan(1)
    expect(r.out, r.trace).toMatch(/query workers: 1 → [23]/)
    expect(new Set(r.queried).size).toBe(PAGES)
    expect(r.queried).toHaveLength(PAGES)
    expectAllPages(dir)
  })

  it("GOATLY_WORKERS sets a fixed number of workers instead", () => {
    const r = build(dir, {
      GOATLY_TEST_MEMORY: `0:64000,150:${own + 1900}`,
      GOATLY_WORKERS: "2",
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toMatch(/follow the free memory/)
    expect(r.out).toMatch(/query workers: 2,/)
    expect(r.counts).toHaveLength(0)
    expect(r.queried).toHaveLength(PAGES)
  })

  it("a fixed number that does not fit runs the workers that do – one at least – and says so", () => {
    // (600 MB more than the build uses: none or one worker fits by the estimate next to what the
    // plan leaves free – one runs either way, not the main thread)
    const r = build(dir, { GOATLY_TEST_MEMORY: `0:${own + 600}`, GOATLY_WORKERS: "3" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(
      /Not enough memory for 3 query workers \(about \d+ MB each, estimated from the site's nodes\) – using 1\. Without GOATLY_WORKERS their number follows what they take\./,
    )
    expect(r.out).toMatch(/query workers: 1,/)
    expect(r.out).toMatch(/start query workers .* 1 worker\b/)
    expect(r.out).not.toMatch(/follow the free memory/)
    expect(r.counts).toHaveLength(0)
    expect(r.queried).toHaveLength(PAGES)
    expectAllPages(dir)
  })
})

describe("adaptive query workers on a site with many nodes its page queries never read", () => {
  const dir = createSite()
  const site = { EXTRA_NODES: "100000" }
  const mayTake = (out: string) => Number(/a worker may take (\d+) MB/.exec(out)?.[1])
  let own = 0
  let estimate = 0

  it("start the workers the estimate left out at once, when the first one's pages showed what one takes", () => {
    const free = build(dir, { ...site, GOATLY_TEST_MEMORY: "0:64000" })
    expect(free.code, free.out).toBe(0)
    own = Number(/this build uses (\d+) MB/.exec(free.out)?.[1])
    estimate = mayTake(free.out)
    // (every node may be loaded into a worker's engine: 1.5 × 1.5 KB each)
    expect(estimate).toBeGreaterThan(400)
    // by that estimate one worker fits next to twice the reserve of 1000 MB and the main thread's
    // room; what the first worker holds after a page of the page query is a fifth of it: both
    // others fit then – started in one step, where the estimate alone adds one at a time, each
    // after memory stayed free for a while
    const r = build(dir, { ...site, GOATLY_TEST_MEMORY: `0:${own + 3200}`, QUERY_MS: "12" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/query workers follow the free memory: 1 of at most 3 to start/)
    expect(r.counts[0], r.trace).toBe(1)
    expect(r.out, r.trace).toMatch(/query workers: 1 → 3 \(.*starting 2 workers/)
    expect(Math.max(...r.counts), r.trace).toBe(3)
    expect(r.out, r.trace).not.toMatch(/stopped a query worker/)
    expect(new Set(r.queried).size).toBe(PAGES)
    expect(r.queried).toHaveLength(PAGES)
    expectAllPages(dir)
  })

  it("estimate a worker by what the main thread's engine held for createPages", () => {
    // (createPages sorted the nodes: what they took in the main thread's engine is the estimate,
    // not 1.5 KB a node – read before the main thread drops its engine for the workers)
    const r = build(dir, { ...site, QUERY_EXTRA: "1", GOATLY_TEST_MEMORY: "0:64000" })
    expect(r.code, r.out).toBe(0)
    expect(mayTake(r.out)).toBeGreaterThan(0)
    expect(mayTake(r.out)).toBeLessThan(estimate - 50)
    expect(r.queried).toHaveLength(PAGES)
  })
})
