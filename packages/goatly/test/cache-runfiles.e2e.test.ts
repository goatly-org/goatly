import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { diff, snapshot } from "./cache-runfiles-helpers"

// The plugin cache's run files in builds of a site, with query workers: failed and killed builds,
// and what the next build keeps (the modules: cache-runfiles.test.ts).

const pkgDir = path.resolve(import.meta.dirname, "..")

/** a plugin that writes to the cache in createPages (main thread) and in a resolver (query workers) */
const WRITER = `
const fs = require("fs")
const path = require("path")
const { isMainThread } = require("worker_threads")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.onPluginInit = async ({ cache }) => {
  log({ api: "onPluginInit", pages: await cache.get("pages"), resolved: await cache.get("resolved-1") })
}
exports.createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { resolved(i: Int!): String }")
}
exports.createResolvers = ({ createResolvers, cache }) => {
  createResolvers({ Query: { resolved: { resolve: async (_, { i }) => {
    log({ api: "resolver", mainThread: isMainThread })
    if (process.env.CACHE_PROBE_KEEP !== "1" || !(await cache.get("resolved-" + i))) await cache.set("resolved-" + i, run)
    return "page " + i
  } } } })
}
exports.createPages = async ({ actions, cache }) => {
  if (process.env.CACHE_PROBE_KEEP !== "1") await cache.set("pages", run)
  const component = path.resolve("src/templates/page.js")
  for (let i = 1; i <= 4; i++) actions.createPage({ path: "/p/" + i, component, context: { i, run } })
}
exports.onPostBuild = () => {
  if (process.env.CACHE_PROBE_FAIL) throw new Error("cache-probe: failing build")
  if (process.env.CACHE_PROBE_KILL) process.kill(process.pid, "SIGKILL")
}
`

describe("e2e: plugin cache run files", () => {
  let site: string
  beforeEach(() => {
    site = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-runfiles-site-"))
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(site, file)), { recursive: true })
      fs.writeFileSync(path.join(site, file), content)
    }
    write("package.json", JSON.stringify({ name: "runfiles-site", private: true }))
    write("gatsby-config.js", `module.exports = { plugins: ["cache-writer"] }\n`)
    write(
      "plugins/cache-writer/package.json",
      JSON.stringify({ name: "cache-writer", version: "1.0.0" }),
    )
    write("plugins/cache-writer/gatsby-node.js", WRITER)
    write(
      "src/templates/page.js",
      `import { graphql } from "gatsby"
export default function Page({ data }) {
  return <p>{data.resolved}</p>
}
export const query = graphql\`query ($i: Int!) { resolved(i: $i) }\`
`,
    )
    write("src/pages/index.js", `export default function Index() {\n  return <h1>Home</h1>\n}\n`)
    const modules = path.join(site, "node_modules")
    fs.mkdirSync(modules)
    fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
    for (const name of ["react", "react-dom"])
      fs.symlinkSync(
        fs.realpathSync(path.join(pkgDir, "node_modules", name)),
        path.join(modules, name),
        "dir",
      )
  })
  afterEach(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const bin = path.join(pkgDir, "bin/goatly.js")
  const build = (run: string, env: Record<string, string> = {}) => {
    const { status, signal, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        GOATLY_SILENT: "",
        CI: "1",
        CACHE_PROBE_RUN: run,
        // (the page queries in query workers)
        GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
        GOATLY_RENDER_WORKERS: "2",
        ...env,
      },
    })
    return { status, signal, output: stdout + stderr }
  }
  const trace = (run: string) =>
    fs
      .readFileSync(path.join(site, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.run === run)
  const lsm = () => path.join(site, ".cache/caches-lsm")

  it("discards the query workers' writes of a failed or killed build, then only creates files", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    // (closed at the end of the build: nothing but the databases)
    expect(fs.readdirSync(lsm()).filter((f) => !f.endsWith(".sqlite"))).toEqual([])

    for (const [run, env] of [
      ["2", { CACHE_PROBE_FAIL: "1" }],
      ["4", { CACHE_PROBE_KILL: "1" }],
    ] as const) {
      const failed = build(run, env)
      expect(failed.status, failed.output).not.toBe(0)
      expect(
        trace(run)
          .filter((e) => e.api === "resolver")
          .map((e) => e.mainThread),
      ).toEqual([false, false, false, false])
      const next = build(String(Number(run) + 1))
      expect(next.status, next.output).toBe(0)
      // (createPages' write was committed with the nodes before the queries ran)
      expect(trace(String(Number(run) + 1)).find((e) => e.api === "onPluginInit")).toEqual({
        run: String(Number(run) + 1),
        api: "onPluginInit",
        pages: run,
        resolved: String(Number(run) - 1),
      })
      expect(next.output).toContain(
        "Reverted 4 plugin cache entries written after the last run that saved its nodes",
      )
    }

    // a build that writes nothing modifies only meta.sqlite
    const before = snapshot(lsm())
    const again = build("6", { CACHE_PROBE_KEEP: "1" })
    expect(again.status, again.output).toBe(0)
    expect(diff(before, snapshot(lsm()))).toEqual({
      created: [],
      modified: ["meta.sqlite"],
      deleted: [],
    })
    // one that writes: new files (and deleted ones, merged into a new file)
    const written = build("7")
    expect(written.status, written.output).toBe(0)
    const changes = diff(before, snapshot(lsm()))
    expect(changes.modified).toEqual(["meta.sqlite"])
    expect(changes.created.length).toBeGreaterThan(0)
    expect(fs.readdirSync(lsm()).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
  })

  it("keeps the cache when a terminated worker left a temp module in a local plugin", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    // (importModule's temp module, as a query worker terminated while it imported the plugin
    // leaves it: it must not change the cache key. Under the id of this process, which runs: the
    // build removes the temp modules of processes that have ended before it computes the key)
    const temp = path.join(
      site,
      `plugins/cache-writer/gatsby-node.js.goatly-0123abcd-${process.pid}-1.mjs`,
    )
    fs.writeFileSync(temp, "export {}\n")
    const next = build("2")
    expect(next.status, next.output).toBe(0)
    expect(fs.existsSync(temp)).toBe(true)
    expect(next.output).not.toContain("deleting the cache")
    expect(trace("2").find((e) => e.api === "onPluginInit")?.pages).toBe("1")
  })
})
