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
 * a page built again shows up twice.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const PAGES = 600

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "adaptive-workers-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "Adaptive" }, trailingSlash: "always" }\n`,
  "gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes(\`type Query { slow(i: Int!): Int }\`)
}
export const createResolvers = ({ createResolvers }) => {
  createResolvers({
    Query: {
      slow: {
        resolve: (_, { i }, context) => {
          const until = performance.now() + (Number(process.env.QUERY_MS) || 0)
          while (performance.now() < until);
          if (process.env.QUERY_LOG) fs.appendFileSync(process.env.QUERY_LOG, i + "\\n")
          // (SITE_PAGES_FROM: the queries of the pages from this one on read SitePage nodes)
          if (i >= (Number(process.env.SITE_PAGES_FROM) || Infinity))
            return context.nodeModel.findAll({ type: "SitePage" }).then(() => i)
          return i
        },
      },
    },
  })
}
export const createPages = ({ actions }) => {
  // (GARBAGE_MB: memory that is garbage by the time the build plans its workers)
  let garbage = []
  for (let k = 0; k < 128 * (Number(process.env.GARBAGE_MB) || 0); k++)
    garbage.push(new Array(1024).fill(k))
  garbage = undefined
  for (let i = 1; i <= (Number(process.env.PAGES) || ${PAGES}); i++)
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
      PAGES: String(PAGES),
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

  it("plan the workers' heaps by the memory that is free when they start", () => {
    // (the garbage of sourcing is collected by then: their limit – a budget on Bun – is a share of
    // the memory that the line with their number names)
    const r = build(dir, { GOATLY_TEST_MEMORY: "0:64000", GARBAGE_MB: "200" })
    expect(r.code, r.out).toBe(0)
    const limit = Number(/query workers: 3, heap (?:limit|budget) (\d+) MB/.exec(r.out)?.[1])
    const uses = Number(/this build uses (\d+) MB/.exec(r.out)?.[1])
    expect(Math.abs(limit - (64000 - uses - 1024) / 4), r.out).toBeLessThan(2)
  })

  it("plan the heaps of a second run by its pages", () => {
    // (the queries of the last 600 of 6,600 pages read SitePage nodes, which the workers of the
    // first run don't have: a second run builds them – 200 pages a worker, too few for a larger
    // young generation to gain anything. In a site of its own: nothing of an earlier build to remove)
    const r = build(createSite(), {
      GOATLY_TEST_MEMORY: "0:64000",
      PAGES: "6600",
      SITE_PAGES_FROM: "6001",
      QUERY_MS: "0",
    })
    expect(r.code, r.out).toBe(0)
    // (600 and those that shared a batch with one of them)
    expect(r.out).toMatch(/Building 6\d\d page\(s\) again in query workers/)
    const young = [
      ...r.out.matchAll(/query workers: 3, heap limit \d+ MB(?:, budget \d+ MB)?(, young[^(]*)?/g),
    ].map((run) => run[1]?.trim() ?? "V8's default")
    expect(young, r.out).toEqual([", young generation 192 MB", "V8's default"])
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

  it("start with one worker and add more when memory frees up", () => {
    // (planning: a seat of 512 MB × 1.25 + 64 MB beside the heap, next to the reserve of 1000 MB
    // and a margin of half the rest – room for one worker with 2408 to 3815 MB free)
    const r = build(dir, { GOATLY_TEST_MEMORY: `0:${own + 2470},40:64000`, QUERY_MS: "12" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/query workers follow the free memory: 1 of at most 3 to start/)
    expect(r.counts[0], r.trace).toBe(1)
    expect(Math.max(...r.counts), r.trace).toBeGreaterThan(1)
    // (as many at once as fit)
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
})

describe("render workers of a build whose main thread ran the page queries", () => {
  const dir = createSite()
  const env = { GOATLY_PARALLEL_QUERIES: "false", QUERY_MS: "0", GARBAGE_MB: "800" }

  it("are planned as they are while there is memory to spare: nothing is released", () => {
    const r = build(dir, { ...env, GOATLY_TEST_MEMORY: "0:64000" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/render workers: 3,/)
    expect(r.out).not.toMatch(/releasing its caches and garbage/)
    expectAllPages(dir)
  })

  it("fit once the main thread gave back what it held for nothing", () => {
    // (2.1 GB, of which sourcing left 0.8 GB as garbage in the main thread: no worker fits beside
    // it. Where the runtime has given that back by then, all three fit at once, without a release)
    const r = build(dir, { ...env, GOATLY_TEST_MEMORY: "2100" })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/releasing its caches and garbage|render workers: 3,/)
    // (where it was measured: elsewhere the system may not count the memory as free at once)
    if (process.platform === "linux") expect(r.out).toMatch(/render workers: [23],/)
    expectAllPages(dir)
  })
})

describe("a build on 2 CPUs: both query workers, or the main thread", () => {
  /**
   * a build of 8,200 pages (from 8,000 it wants two workers) in 3 GB, after one that saved this –
   * each in a site of its own: nothing of an earlier build to remove
   */
  const buildAfter = (saved: object) => {
    const dir = createSite()
    const file = path.join(dir, ".cache", "worker-need.json")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(saved))
    const r = build(
      dir,
      {
        GOATLY_CPU_COUNT: "2",
        GOATLY_RENDER_WORKERS: "",
        GOATLY_MEMORY_RESERVE_MB: "",
        GOATLY_TEST_MEMORY: "0:3000",
        PAGES: "8200",
        QUERY_MS: "0",
      },
      { clean: false },
    )
    return {
      ...r,
      saved: JSON.parse(fs.readFileSync(file, "utf8")),
      built: fs.existsSync(path.join(dir, "public", "p8200", "index.html")),
    }
  }

  it("starts both when no worker told a need: their heaps with the caches in them don't decide", () => {
    // (heaps of 1.5 GB: two seats of that size don't fit, and a build that starts none of them
    // would save nothing else for the next one)
    const r = buildAfter({ version: 2, needMb: 1500 })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/query workers follow the free memory: 2 of at most 2 to start/)
    expect(r.out).not.toMatch(/running the page queries in the main thread/)
    expect(r.built).toBe(true)
  })

  it("stays in the main thread when a worker told that it needs as much, and says why", () => {
    const saved = { version: 2, needMb: 1500, toldMb: 1400 }
    const r = buildAfter(saved)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(
      "not enough memory for 2 query workers (about 1400 MB each, as workers of an earlier build told: .cache/worker-need.json) – running the page queries in the main thread",
    )
    expect(r.out).not.toMatch(/query workers follow the free memory/)
    expect(r.saved).toEqual(saved)
    expect(r.built).toBe(true)
  })
})
