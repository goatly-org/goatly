import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  readPartitionedHtmlState,
  writePartitionedHtmlState,
} from "../src/node/build/partitioned-state"
import { TEMP_MODULE } from "../src/node/loader/import-module"
import { changed, removed, snapshot, tick } from "./partitioned-state-helpers"

// The build state of the kitchen sink fixture: what builds of a copy of it write, and what the next
// build trusts (the modules: partitioned-state.test.ts).

const fixture = path.resolve(import.meta.dirname, "fixtures/kitchen-sink")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
// (next to the fixture: its node_modules links are relative)
const site = path.resolve(import.meta.dirname, `fixtures/.partitioned-kitchen-sink-${process.pid}`)

describe("e2e: build state", () => {
  const buildSite = (env: Record<string, string> = {}) =>
    execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        GOATLY_SILENT: "",
        CI: "1",
        ...env,
      },
    })
  const line = (out: string, re: RegExp) =>
    out.split("\n").find((l) => re.test(l) && !l.includes(" - running for ")) ?? ""
  const queriesRun = (out: string) =>
    Number(/run page queries - [\d.]+s - (\d+)\//.exec(out)?.[1] ?? 0)
  const htmlUnchanged = (out: string) =>
    Number(/(\d+) unchanged/.exec(line(out, /static HTML/))?.[1] ?? 0)
  const cacheDir = path.join(site, ".cache")
  /** the build state files (not the node store and plugin cache: other components) */
  const stateFiles = () => {
    const all = snapshot(cacheDir)
    return new Map(
      [...all].filter(
        ([f]) =>
          f.startsWith(`data${path.sep}query-state${path.sep}`) ||
          f.startsWith(`html-state${path.sep}`) ||
          [
            "match-paths.json",
            "redirects.json",
            "not-found-pages.json",
            "goatly-cache.json",
            path.join("data", "site-page-nodes.json"),
            path.join("data", "inference-state.v8"),
          ].includes(f),
      ),
    )
  }

  /** the node states of all partitions of the query state */
  const nodeStates = (): Record<string, unknown> => {
    const dir = path.join(cacheDir, "data", "query-state")
    const states: Record<string, unknown> = {}
    for (const f of fs.readdirSync(dir))
      if (/^nodes-[0-9a-f]{2,4}-[0-9a-f]{16}\.json$/.test(f))
        Object.assign(states, JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
    return states
  }

  beforeAll(() => {
    fs.cpSync(fixture, site, {
      recursive: true,
      verbatimSymlinks: true,
      // (not the temp modules goatly writes next to gatsby-config while kitchen-sink.e2e.test.ts
      // runs it in the fixture: one removed between the listing and the copy fails cpSync)
      filter: (src) =>
        ![".cache", "public"].includes(path.relative(fixture, src)) && !TEMP_MODULE.test(src),
    })
    buildSite()
  })
  afterAll(() => fs.rmSync(site, { recursive: true, force: true }))

  it("writes the partitioned state files", () => {
    expect(fs.existsSync(path.join(cacheDir, "data/query-state/head.json"))).toBe(true)
    expect(fs.existsSync(path.join(cacheDir, "html-state/head.json"))).toBe(true)
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(false)
    const files = [...snapshot(cacheDir).keys()]
    expect(files.filter((f) => path.basename(f).startsWith(".tmp-"))).toEqual([])
  })

  it("rewrites no state file in an unchanged build (the changed node's partition and the head only)", async () => {
    // (the partition with the SiteBuildMetadata node: its buildTime changes with every build)
    const before = stateFiles()
    expect(before.size).toBeGreaterThan(10)
    const nodesBefore = nodeStates()
    await tick()
    const out = buildSite()
    expect(queriesRun(out)).toBe(0)
    expect(htmlUnchanged(out)).toBe(6)
    const after = stateFiles()
    // (no HTML state file: not marked pending either. The head keeps its generation)
    const written = changed(before, after)
    expect(written.sort()).toEqual([
      path.join("data", "query-state", "head.json"),
      expect.stringMatching(/nodes-[0-9a-f]{2}-[0-9a-f]{16}\.json$/),
    ])
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(false)
    // (only that node changed: other nodes can share its partition, their ids depend on the site's path)
    const nodesAfter = nodeStates()
    const changedNodes = Object.keys(nodesAfter).filter(
      (id) => JSON.stringify(nodesAfter[id]) !== JSON.stringify(nodesBefore[id]),
    )
    expect(changedNodes).toEqual(["SiteBuildMetadata"])
    expect(Object.keys(nodesAfter).sort()).toEqual(Object.keys(nodesBefore).sort())
    expect(removed(before, after)).toHaveLength(1)
    const generation = () =>
      JSON.parse(fs.readFileSync(path.join(cacheDir, "data/query-state/head.json"), "utf8"))
        .generation as string
    const kept = generation()
    // the next build still trusts the saved node digests, and keeps the state again
    await tick()
    const again = buildSite({ GOATLY_VERBOSE: "1" })
    expect(queriesRun(again)).toBe(0)
    expect(again).toContain("build state unchanged")
    expect(generation()).toBe(kept)
  })

  it("re-runs only the queries depending on changed nodes and writes few partitions", async () => {
    const before = stateFiles()
    await tick()
    const out = buildSite({ KS_PRODUCT_2_PRICE_BUMP: "5" })
    expect(queriesRun(out)).toBe(2)
    expect(htmlUnchanged(out)).toBe(4)
    expect(fs.readFileSync(path.join(site, "public/index.html"), "utf8")).toContain("$25")
    const written = changed(before, stateFiles())
    expect(written).toContain(path.join("data", "query-state", "head.json"))
    // a node partition, the two pages' partitions (query and HTML state) and the heads
    expect(written.length).toBeLessThanOrEqual(8)
    for (const f of ["match-paths.json", "redirects.json", "goatly-cache.json"])
      expect(written).not.toContain(f)
    const back = buildSite()
    expect(queriesRun(back)).toBe(2)
    expect(htmlUnchanged(back)).toBe(4)
  })

  it("does not trust the output of a failed build", () => {
    // a stale record for the about page: the failing build has to render it
    const stateDir = path.join(cacheDir, "html-state")
    const state = readPartitionedHtmlState(stateDir)!
    expect(state.pages["/about"]).toBeDefined()
    writePartitionedHtmlState(stateDir, { ...state, pages: { ...state.pages, "/about": "x" } })
    expect(() => buildSite({ KS_FAIL_ABOUT: "1", KS_PRODUCT_2_PRICE_BUMP: "3" })).toThrow()
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(true)
    // back to the previous input: every page is rendered again, the changed query runs again
    const out = buildSite()
    expect(htmlUnchanged(out)).toBe(0)
    expect(queriesRun(out)).toBeGreaterThanOrEqual(1)
    expect(
      fs.readFileSync(path.join(site, "public/products/product-2/index.html"), "utf8"),
    ).toContain("$20")
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(false)
    expect(htmlUnchanged(buildSite())).toBe(6)
  })

  it("leaves the query workers' inference file untouched when it did not change", async () => {
    // (2 workers also on a 2-core machine: the default is one less than the cores)
    const workers = {
      GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
      GOATLY_RENDER_WORKERS: "2",
    }
    buildSite({ ...workers, KS_PRODUCT_2_PRICE_BUMP: "4" })
    const file = path.join("data", "inference.v8")
    const before = snapshot(cacheDir)
    expect(before.has(file)).toBe(true)
    await tick()
    const out = buildSite(workers)
    expect(line(out, /run page queries and build static HTML/)).toMatch(/workers/)
    expect(changed(before, snapshot(cacheDir))).not.toContain(file)
  })
})
