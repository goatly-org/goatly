import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { closeCaches, getCache, setCacheRoot } from "../src/node/cache"

/**
 * The plugin cache (`cache`) over several builds of a small site whose local plugin records what it
 * reads from the cache in each API (in trace.jsonl).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")

const PLUGIN = `
const fs = require("fs")
const path = require("path")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.onPreInit = () => log({ api: "onPreInit" })
exports.onPluginInit = async ({ cache }) => {
  log({ api: "onPluginInit", token: await cache.get("token") })
  await cache.set("init", run)
}
exports.sourceNodes = async ({ cache, actions, getNodesByType, createContentDigest }) => {
  log({ api: "sourceNodes", init: await cache.get("init") })
  await cache.set("token", run)
  // delta sourcing: keeps the restored items, creates the ones added since the stored "since"
  for (const node of getNodesByType("Item")) actions.touchNode(node)
  const items = (process.env.CACHE_PROBE_ITEMS ?? "").split(",").filter(Boolean).map(Number)
  const since = (await cache.get("since")) ?? 0
  for (const n of items.filter((n) => n > since))
    actions.createNode({ id: "item-" + n, n, internal: { type: "Item", contentDigest: createContentDigest({ n }) } })
  if (items.length) await cache.set("since", Math.max(...items))
}
exports.createPages = async ({ getNodesByType }) => {
  log({ api: "createPages", items: getNodesByType("Item").map((node) => node.n).sort() })
  if (process.env.CACHE_PROBE_FAIL) {
    // (after the cache's write-behind (2 s) committed what sourceNodes wrote)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    throw new Error("cache-probe: failing build")
  }
}
`

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-plugin-cache-"))
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  write("package.json", JSON.stringify({ name: "plugin-cache-site", private: true }))
  write("gatsby-config.js", `module.exports = { plugins: ["cache-probe"] }\n`)
  write(
    "plugins/cache-probe/package.json",
    JSON.stringify({ name: "cache-probe", version: "1.0.0" }),
  )
  write("plugins/cache-probe/gatsby-node.js", PLUGIN)
  write("src/pages/index.js", `export default function Index() {\n  return <h1>Home</h1>\n}\n`)
  const modules = path.join(dir, "node_modules")
  fs.mkdirSync(modules)
  fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
  for (const name of ["react", "react-dom"])
    fs.symlinkSync(
      fs.realpathSync(path.join(pkgDir, "node_modules", name)),
      path.join(modules, name),
      "dir",
    )
  return dir
}

describe("e2e: plugin cache lifecycle", () => {
  let site: string
  beforeAll(() => {
    site = createSite()
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const build = (run: string, env: Record<string, string> = {}) =>
    execFileSync(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1", CACHE_PROBE_RUN: run, ...env },
    })
  const trace = (run: string) =>
    fs
      .readFileSync(path.join(site, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.run === run)
  const entry = (run: string, api: string) => trace(run).find((e) => e.api === api)

  it("runs onPluginInit after the cache was invalidated (like Gatsby)", () => {
    build("1")
    expect(trace("1").find((e) => e.api === "sourceNodes").init).toBe("1")
    // a changed gatsby-config deletes the cache
    fs.appendFileSync(path.join(site, "gatsby-config.js"), "// changed\n")
    build("2")
    // onPluginInit no longer reads the deleted cache of the previous config …
    expect(entry("2", "onPluginInit")).toEqual({ run: "2", api: "onPluginInit" })
    // … and what it writes is kept
    expect(entry("2", "sourceNodes").init).toBe("2")
    expect(trace("2").map((e) => e.api)).toEqual([
      "onPreInit",
      "onPluginInit",
      "sourceNodes",
      "createPages",
    ])
  })

  it("deletes the plugin caches when no nodes were restored", async () => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    // a failed first build: sources items 1-3 and stores since = 3, then fails before its nodes are
    // persisted
    expect(() => build("3", { CACHE_PROBE_ITEMS: "1,2,3", CACHE_PROBE_FAIL: "1" })).toThrow()
    expect(entry("3", "createPages").items).toEqual([1, 2, 3])
    // (cache.ts committed since = 3 after 2 s, before the build failed)
    setCacheRoot(path.join(site, ".cache"))
    expect(await getCache("cache-probe").get("since")).toBe(3)
    closeCaches()
    // nothing to restore: the source plugin must not resume from since = 3
    build("4", { CACHE_PROBE_ITEMS: "1,2,3" })
    expect(entry("4", "onPluginInit").token).toBeUndefined()
    expect(entry("4", "createPages").items).toEqual([1, 2, 3])
    // restored nodes keep the plugin caches
    build("5", { CACHE_PROBE_ITEMS: "1,2,3,4" })
    expect(entry("5", "onPluginInit").token).toBe("4")
    expect(entry("5", "createPages").items).toEqual([1, 2, 3, 4])
    // a missing cache key: nothing is restored either
    fs.rmSync(path.join(site, ".cache/little-gatsby-cache.json"))
    build("6", { CACHE_PROBE_ITEMS: "1,2,3,4" })
    expect(entry("6", "onPluginInit").token).toBeUndefined()
    expect(entry("6", "createPages").items).toEqual([1, 2, 3, 4])
  })
})

describe("e2e: datastore without load()", () => {
  let site: string
  beforeAll(() => {
    site = createSite()
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  /** output lines of a build (not silent); `strip`: the logfile store's methods to remove */
  const build = (strip = "") => {
    const result = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        LITTLE_GATSBY_SILENT: "",
        CACHE_PROBE_RUN: "1",
        DATASTORE_STRIP: strip,
      },
    })
    expect(result.status, result.stderr).toBe(0)
    return `${result.stdout}\n${result.stderr}`.split("\n")
  }
  // (the warning's lines, whatever its wording)
  const warningsIn = (lines: string[]) => lines.filter((line) => line.includes('The datastore "'))
  const buildWarnings = (strip = "") => warningsIn(build(strip))
  const clean = () => execFileSync(process.execPath, [bin, "clean"], { cwd: site, stdio: "pipe" })
  // the site's config: the logfile store without the methods named in DATASTORE_STRIP (picked by an
  // environment variable, so that switching keeps the cache key)
  const useStripConfig = () => {
    const config = path.join(site, "gatsby-config.mjs")
    if (fs.existsSync(config)) return
    fs.rmSync(path.join(site, "gatsby-config.js"), { force: true })
    fs.writeFileSync(
      config,
      `import { LogFileDataStore } from "gatsby/node"
const strip = (process.env.DATASTORE_STRIP ?? "").split(",").filter(Boolean)
export default {
  plugins: ["cache-probe"],
  datastore: strip.length
    ? ({ cacheDir }) =>
        Object.assign(new LogFileDataStore({ cacheDir }), {
          name: "logfile without " + strip.join(" and "),
          ...Object.fromEntries(strip.map((method) => [method, undefined])),
        })
    : undefined,
}
`,
    )
  }

  it("does not warn with the default store", () => {
    expect(buildWarnings()).toEqual([])
    // (plugin caches of the first build)
    expect(buildWarnings()).toEqual([])
  })

  it("warns when a store without load() finds the plugin caches of an earlier run", () => {
    useStripConfig()
    // the new config file changes the cache key, which deletes the plugin caches of the builds
    // above: nothing kept
    expect(buildWarnings("load,persist")).toEqual([])
    // starts empty, the plugin caches of the previous run are kept
    const warnings = buildWarnings("load,persist")
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(
      'The datastore "logfile without load and persist" does not restore nodes',
    )
    // a missing cache key, unlike a changed one, keeps them too
    fs.rmSync(path.join(site, ".cache/little-gatsby-cache.json"))
    expect(buildWarnings("load,persist")).toHaveLength(1)
    // persist() alone does not help, the nodes are never loaded; a cleaned .cache keeps nothing
    clean()
    expect(buildWarnings("load")).toEqual([])
    expect(buildWarnings("load")).toHaveLength(1)
  })

  it("does not warn for a store with load() but without persist()", () => {
    useStripConfig()
    clean()
    expect(buildWarnings("persist")).toEqual([])
    // load() restores nothing: bootstrap deletes the plugin caches itself
    const output = build("persist")
    expect(warningsIn(output)).toEqual([])
    expect(output.some((line) => line.includes("deleting the plugin caches"))).toBe(true)
  })
})
