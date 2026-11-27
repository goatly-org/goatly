import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  closeCaches,
  DAMAGE_MARKER,
  getCache,
  openBuiltinSqlite,
  setCacheRoot,
} from "../src/node/cache"
import { sameBoot, UNSYNCED_MARKER } from "../src/node/cache-sync"
import { stopProcess, waitForOutput } from "./e2e-helpers"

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

exports.onPreInit = () =>
  log({ api: "onPreInit", unsynced: fs.existsSync(".cache/little-gatsby-cache.unsynced") })
exports.onPluginInit = async ({ cache }) => {
  log({ api: "onPluginInit", token: await cache.get("token") })
  await cache.set("init", run)
}
exports.sourceNodes = async ({ cache, actions, getNodesByType, createContentDigest }) => {
  log({ api: "sourceNodes", init: await cache.get("init"), restored: getNodesByType("Item").length })
  await cache.set("token", run)
  // (a value of 1 MB overwritten in every run: its commit frees the undo log's copy of the old one)
  if (process.env.CACHE_PROBE_BLOB) await cache.set("blob", run + "x".repeat(1 << 20))
  // delta sourcing: keeps the restored items, creates the ones added since the stored "since"
  for (const node of getNodesByType("Item")) actions.touchNode(node)
  const items = (process.env.CACHE_PROBE_ITEMS ?? "").split(",").filter(Boolean).map(Number)
  const since = (await cache.get("since")) ?? 0
  for (const n of items.filter((n) => n > since))
    actions.createNode({ id: "item-" + n, n, internal: { type: "Item", contentDigest: createContentDigest({ n }) } })
  if (items.length) await cache.set("since", Math.max(...items))
}
exports.createPages = async ({ actions, getNodesByType }) => {
  log({ api: "createPages", items: getNodesByType("Item").map((node) => node.n).sort() })
  if (process.env.CACHE_PROBE_PAGES)
    for (const node of getNodesByType("Item"))
      actions.createPage({ path: "/item/" + node.n, component: path.resolve("src/pages/index.js") })
  // (until the process is killed)
  if (process.env.CACHE_PROBE_HANG) await new Promise(() => setInterval(() => {}, 1000))
  if (process.env.CACHE_PROBE_FAIL) {
    // (after the cache's write-behind (2 s) committed what sourceNodes wrote)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    throw new Error("cache-probe: failing build")
  }
}
`

/** a plugin whose cache hits skip writing a file to public/ (like remark sub-plugins) */
const PUBLIC_PLUGIN = `
const fs = require("fs")
const path = require("path")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.sourceNodes = async ({ cache, actions, getNodesByType, createContentDigest }) => {
  log({ api: "sourceNodes", restored: getNodesByType("Doc").length, token: await cache.get("token") })
  await cache.set("token", run)
  actions.createNode({ id: "doc", internal: { type: "Doc", contentDigest: createContentDigest("doc") } })
}
exports.createPages = async ({ cache }) => {
  const copied = await cache.get("copied")
  log({ api: "createPages", copied })
  if (copied) return
  const file = path.join(process.cwd(), "public/static/doc.txt")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, run)
  await cache.set("copied", run)
}
`

/** with the nodes outside .cache/data, which the deletion keeps: only skipping load() drops them */
const PUBLIC_CONFIG = `
const path = require("path")
const { logFileDataStore } = require("gatsby/node")
module.exports = {
  plugins: ["public-probe"],
  datastore: logFileDataStore({ dir: path.join(__dirname, ".cache/nodes") }),
}
`

function createSite(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-plugin-cache-"))
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  write("package.json", JSON.stringify({ name: "plugin-cache-site", private: true }))
  for (const [file, content] of Object.entries(files)) write(file, content)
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

const buildSite = (site: string, run: string, env: Record<string, string> = {}) =>
  execFileSync(process.execPath, [bin, "build"], {
    cwd: site,
    stdio: "pipe",
    encoding: "utf8",
    env: { ...process.env, LITTLE_GATSBY_SILENT: "1", CACHE_PROBE_RUN: run, ...env },
  })
const readTrace = (site: string, run: string) =>
  fs
    .readFileSync(path.join(site, "trace.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.run === run)

describe("e2e: plugin cache lifecycle", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["cache-probe"] }\n`,
      "plugins/cache-probe/package.json": JSON.stringify({ name: "cache-probe", version: "1.0.0" }),
      "plugins/cache-probe/gatsby-node.js": PLUGIN,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const build = (run: string, env: Record<string, string> = {}) => buildSite(site, run, env)
  const trace = (run: string) => readTrace(site, run)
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

  it("reverts the cache writes of a build that did not persist its nodes", async () => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    build("7", { CACHE_PROBE_ITEMS: "1,2,3" })
    expect(entry("7", "createPages").items).toEqual([1, 2, 3])
    // items 4 and 5 are added upstream: the next build sources them and stores since = 5, then
    // fails before its nodes are persisted
    expect(() => build("8", { CACHE_PROBE_ITEMS: "1,2,3,4,5", CACHE_PROBE_FAIL: "1" })).toThrow()
    expect(entry("8", "createPages").items).toEqual([1, 2, 3, 4, 5])
    // (the write-behind committed since = 5 before the build failed)
    setCacheRoot(path.join(site, ".cache"))
    expect(await getCache("cache-probe").get("since")).toBe(5)
    closeCaches()
    // the nodes of build 7 are restored: the source plugin must resume from since = 3
    build("9", { CACHE_PROBE_ITEMS: "1,2,3,4,5" })
    expect(entry("9", "createPages").items).toEqual([1, 2, 3, 4, 5])
    expect(entry("9", "onPluginInit").token).toBe("7")
  })

  it("gives the free pages of caches.sqlite back when a build ends", async () => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    for (const run of ["10", "11"]) build(run, { CACHE_PROBE_BLOB: "1" })
    const db = openBuiltinSqlite(path.join(site, ".cache/caches.sqlite"))!
    const pragma = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0])
    try {
      expect([pragma("auto_vacuum"), pragma("freelist_count")]).toEqual([2, 0])
    } finally {
      db.close()
    }
    setCacheRoot(path.join(site, ".cache"))
    expect(((await getCache("cache-probe").get("blob")) as string).slice(0, 2)).toBe("11")
    closeCaches()
  })
})

/** a source plugin that hands data from sourceNodes (main thread) to a resolver (query workers) */
const SHARER = `
const path = require("path")
exports.sourceNodes = async ({ actions, createContentDigest, cache }) => {
  await cache.set("authors", { a1: "Ada", a2: "Grace" })
  for (let i = 0; i < 4; i++) {
    const author = i % 2 ? "a1" : "a2"
    const internal = { type: "Post", contentDigest: createContentDigest({ i }) }
    actions.createNode({ id: "post-" + i, author, internal })
  }
}
exports.createResolvers = ({ createResolvers, cache }) => {
  createResolvers({ Post: { authorName: { type: "String", resolve: async (node) => {
    const authors = await cache.get("authors")
    return authors ? authors[node.author] : "MISSING"
  } } } })
}
exports.createPages = ({ actions }) => {
  const component = path.resolve("src/templates/post.js")
  for (let i = 0; i < 4; i++)
    actions.createPage({ path: "/p/" + i, component, context: { id: "post-" + i } })
}
`

describe("e2e: plugin cache that cannot be opened", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      // (BREAK_PLUGIN_CACHE: caches.sqlite becomes a directory after the main thread opened it,
      // when it persists the nodes for the query workers)
      "gatsby-config.mjs": `
import fs from "node:fs"
import path from "node:path"
import { isMainThread } from "node:worker_threads"
import { logFileDataStore } from "gatsby/node"
const logFile = logFileDataStore()
export default {
  plugins: ["sharer"],
  datastore: (options) => {
    const store = logFile(options)
    const persist = store.persist.bind(store)
    store.persist = async () => {
      await persist()
      const file = path.join(options.cacheDir, "caches.sqlite")
      if (!isMainThread || !process.env.BREAK_PLUGIN_CACHE || !fs.statSync(file).isFile()) return
      fs.rmSync(file)
      fs.mkdirSync(file)
    }
    return store
  },
}
`,
      "plugins/sharer/package.json": JSON.stringify({ name: "sharer", version: "1.0.0" }),
      "plugins/sharer/gatsby-node.js": SHARER,
      "src/templates/post.js": `import { graphql } from "gatsby"
export default function Post({ data }) {
  return <p>{"author: " + data.post.authorName}</p>
}
export const query = graphql\`query ($id: String!) { post(id: { eq: $id }) { authorName } }\`
`,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const build = (env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", ...env },
    })
    return { status, output: stdout + stderr }
  }
  /** the page queries run again (the nodes are restored: the plugin caches are kept) */
  const forgetQueries = () => {
    for (const file of ["data/query-state.json", "html-state.json"])
      fs.rmSync(path.join(site, ".cache", file), { force: true })
  }
  const queryWorkers = {
    LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
    LITTLE_GATSBY_RENDER_WORKERS: "2",
  }
  const authors = () =>
    [0, 1, 2, 3].map(
      (i) =>
        fs
          .readFileSync(path.join(site, `public/p/${i}/index.html`), "utf8")
          .match(/author: (\w+)/)?.[1],
    )

  it("runs the page queries in the main thread when its entries are kept in memory", () => {
    expect(build({ LITTLE_GATSBY_PARALLEL_QUERIES: "false" }).status).toBe(0)
    const file = path.join(site, ".cache/caches.sqlite")
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true })
    fs.mkdirSync(file)
    forgetQueries()
    const { status, output } = build({ ...queryWorkers, LITTLE_GATSBY_VERBOSE: "1" })
    expect(status, output).toBe(0)
    expect(authors()).toEqual(["Grace", "Ada", "Grace", "Ada"])
    expect(output.match(/The plugin cache could not be opened/g)).toHaveLength(1)
    expect(output).toContain("plugin cache not shared between threads")
    expect(fs.statSync(file).isDirectory()).toBe(true)
  })

  it("fails the build when a query worker cannot open the plugin cache", () => {
    fs.rmSync(path.join(site, ".cache/caches.sqlite"), { recursive: true, force: true })
    forgetQueries()
    const { status, output } = build({ ...queryWorkers, BREAK_PLUGIN_CACHE: "1" })
    expect(status, output).not.toBe(0)
    expect(output).toContain("query worker: could not open the plugin cache")
    expect(output).not.toContain("The plugin cache could not be opened")
  })
})

/**
 * a resolver that memoizes about 3 KB per node in the cache (one entry per database page), like
 * gatsby-transformer-remark: a rejected cache.get fails the query. With CACHE_PROBE_SETTINGS, a
 * source plugin's state as well: its settings, read back by a resolver, and an entry per node (read
 * while sourcing, in the main thread).
 */
const MEMO = `
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { isMainThread } = require("worker_threads")
const run = process.env.CACHE_PROBE_RUN
const settings = process.env.CACHE_PROBE_SETTINGS
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.sourceNodes = async ({ actions, cache, createContentDigest }) => {
  if (settings) await cache.set("settings", { version: settings })
  for (let n = 0; n < 200; n++) {
    if (settings) {
      const entry = await cache.get("entry-" + n)
      if (entry?.version !== settings)
        await cache.set("entry-" + n, { version: settings, pad: crypto.randomBytes(1500).toString("hex") })
    }
    actions.createNode({ id: "item-" + n, n, internal: { type: "Item", contentDigest: createContentDigest({ n }) } })
  }
}
exports.createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Item implements Node { n: Int, memo: String, version: String }")
}
exports.createResolvers = ({ createResolvers, cache }) => {
  createResolvers({ Item: {
    memo: { resolve: async (item) => {
      let memo = await cache.get("memo-" + item.n)
      log({ api: "resolver", n: item.n, hit: memo !== undefined, mainThread: isMainThread })
      if (memo === undefined) {
        memo = crypto.createHash("sha256").update(String(item.n)).digest("hex").repeat(47)
        await cache.set("memo-" + item.n, memo)
      }
      return memo
    } },
    version: { resolve: async () => (await cache.get("settings"))?.version ?? "none" },
  } })
}
exports.createPages = ({ actions }) => {
  // (the run in the context: the page queries run again in every build)
  const component = path.resolve("src/templates/list.js")
  for (let i = 0; i < 4; i++) actions.createPage({ path: "/list/" + i, component, context: { skip: i * 50, run } })
}
`

describe("e2e: damaged plugin cache", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["memo"] }\n`,
      "plugins/memo/package.json": JSON.stringify({ name: "memo", version: "1.0.0" }),
      "plugins/memo/gatsby-node.js": MEMO,
      "src/templates/list.js": `import { graphql } from "gatsby"
export default function List({ data }) {
  return <ul>{data.allItem.nodes.map((item) => <li key={item.n}>{item.n + ":" + item.memo.slice(0, 8) + ":" + item.version}</li>)}</ul>
}
export const query = graphql\`query ($skip: Int!) {
  allItem(sort: { n: ASC }, skip: $skip, limit: 50) { nodes { n memo version } }
}\`
`,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const file = () => path.join(site, ".cache/caches.sqlite")
  const build = (run: string, settings = "", env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        LITTLE_GATSBY_SILENT: "",
        CI: "1",
        CACHE_PROBE_RUN: run,
        CACHE_PROBE_SETTINGS: settings,
        LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
        LITTLE_GATSBY_RENDER_WORKERS: "2",
        ...env,
      },
    })
    return { status, output: stdout + stderr }
  }
  /** the resolvers of a run: where they ran, and how many found their memo */
  const resolvers = (run: string) => {
    const entries = readTrace(site, run).filter((entry) => entry.api === "resolver")
    return {
      count: entries.length,
      hits: entries.filter((entry) => entry.hit).length,
      mainThread: entries.filter((entry) => entry.mainThread).length,
    }
  }
  /** every list page shows each item's memo, and the version of the settings */
  const expectPages = (version = "none") => {
    for (let i = 0; i < 4; i++) {
      const html = fs.readFileSync(path.join(site, `public/list/${i}/index.html`), "utf8")
      for (let n = i * 50; n < i * 50 + 50; n++) {
        const memo = crypto.createHash("sha256").update(String(n)).digest("hex").slice(0, 8)
        expect(html).toContain(`<li>${n}:${memo}:${version}</li>`)
      }
    }
  }
  /** every fourth page from page 10 on (after the tables' first pages): about one in four entries */
  const damagePages = () => {
    // (the build left its last writes in the WAL: checkpointed into the database first)
    const db = openBuiltinSqlite(file())!
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    db.close()
    const fd = fs.openSync(file(), "r+")
    try {
      for (let page = 10; page <= fs.fstatSync(fd).size / 4096; page += 4)
        fs.writeSync(fd, crypto.randomBytes(4096), 0, 4096, (page - 1) * 4096)
    } finally {
      fs.closeSync(fd)
    }
  }
  const damagedWarning = "The cache is damaged and is deleted at the next start"
  const deletedWarning = "The cache was damaged and has been deleted, this run starts without it"
  const occurrences = (output: string, text: string) => output.split(text).length - 1
  const marker = () => path.join(site, ".cache", DAMAGE_MARKER)
  /** a warm build after a cold one: every memo found, nothing about the cache */
  const expectWarm = (run: string, settings = "") => {
    const warm = build(run, settings)
    expect(warm.status, warm.output).toBe(0)
    expect(resolvers(run)).toEqual({ count: 200, hits: 200, mainThread: 0 })
    expect(warm.output).not.toMatch(/damaged|plugin cache/)
  }

  it("reads damaged pages as misses, and deletes the cache at the next start", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    expect(resolvers("1")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    damagePages()

    const damaged = build("2")
    expect(damaged.status, damaged.output).toBe(0)
    const { count, hits, mainThread } = resolvers("2")
    expect({ count, mainThread }).toEqual({ count: 200, mainThread: 0 })
    expect(hits).toBeLessThan(200)
    expectPages()
    // (once in each thread that found it: the query workers, maybe the main thread's commit)
    expect(occurrences(damaged.output, damagedWarning), damaged.output).toBeGreaterThanOrEqual(1)
    expect(occurrences(damaged.output, damagedWarning), damaged.output).toBeLessThanOrEqual(3)
    expect(damaged.output).toContain(`${damagedWarning}. Until then plugins miss`)
    expect(damaged.output).not.toContain(deletedWarning)
    expect(fs.readFileSync(marker(), "utf8")).toBe("database disk image is malformed")

    const next = build("3")
    expect(next.status, next.output).toBe(0)
    expect(occurrences(next.output, deletedWarning), next.output).toBe(1)
    expect(next.output).toContain(`${deletedWarning}: database disk image is malformed`)
    expect(next.output).not.toContain(damagedWarning)
    expect(fs.existsSync(marker())).toBe(false)
    expect(resolvers("3")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    expectPages()
    expectWarm("4")
  })

  it("deletes the cache when the start finds its database damaged: the same build is cold", () => {
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(file() + suffix, { force: true })
    fs.writeFileSync(file(), crypto.randomBytes(8192))
    const { status, output } = build("5")
    expect(status, output).toBe(0)
    expect(occurrences(output, deletedWarning), output).toBe(1)
    expect(output).toContain(`${deletedWarning}: file is not a database`)
    expect(output).not.toContain(damagedWarning)
    expect(output).not.toContain("The plugin cache could not be opened")
    // (the query workers use the new database)
    expect(resolvers("5")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    expectPages()
    expectWarm("6")
  })

  it("reads misses for the rest of the build once the main thread finds the database damaged while sourcing", () => {
    const first = build("7", "1")
    expect(first.status, first.output).toBe(0)
    expectPages("1")
    damagePages()
    // (the source plugin reads its entries: damaged pages)
    const damaged = build("8", "2")
    expect(damaged.status, damaged.output).toBe(0)
    expect(occurrences(damaged.output, damagedWarning), damaged.output).toBe(1)
    // the settings written while sourcing are dropped too: a miss, never those of the build before
    // (the page queries run in the main thread, whose reads are misses)
    expectPages("none")
    expect(resolvers("8")).toEqual({ count: 200, hits: 0, mainThread: 200 })
    const next = build("9", "3")
    expect(next.status, next.output).toBe(0)
    expect(occurrences(next.output, deletedWarning), next.output).toBe(1)
    expectPages("3")
    expect(resolvers("9")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    expectWarm("10", "3")
  })

  it("deletes the cache when the start finds gatsby-core-utils' database damaged", () => {
    const store = path.join(site, ".cache/data/gatsby-core-utils.sqlite")
    fs.mkdirSync(path.dirname(store), { recursive: true })
    fs.writeFileSync(store, crypto.randomBytes(8192))
    const { status, output } = build("11")
    expect(status, output).toBe(0)
    expect(output).toContain(`${deletedWarning}: file is not a database`)
    expect(fs.existsSync(store)).toBe(false)
    expect(resolvers("11")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    expectWarm("12")
  })

  it("deletes the cache when the start finds meta.sqlite damaged (partitioned layout)", () => {
    const partitioned = { LITTLE_GATSBY_CACHE_LAYOUT: "partitioned" }
    // (switches the layout: deletes the cache)
    const cold = build("13", "", partitioned)
    expect(cold.status, cold.output).toBe(0)
    const lsm = path.join(site, ".cache/caches-lsm")
    expect(fs.readdirSync(lsm).filter((f) => f.startsWith("run-")).length).toBeGreaterThan(0)
    fs.writeFileSync(path.join(lsm, "meta.sqlite"), crypto.randomBytes(8192))
    const { status, output } = build("14", "", partitioned)
    expect(status, output).toBe(0)
    expect(occurrences(output, deletedWarning), output).toBe(1)
    expect(output).toContain(`${deletedWarning}: file is not a database`)
    expect(output).not.toContain(damagedWarning)
    // (the query workers use the new files)
    expect(resolvers("14")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    expectPages()
    const warm = build("15", "", partitioned)
    expect(warm.status, warm.output).toBe(0)
    expect(resolvers("15")).toEqual({ count: 200, hits: 200, mainThread: 0 })
    expect(warm.output).not.toMatch(/damaged|plugin cache/)
  })
})

describe("e2e: cache after the system went down", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["cache-probe"] }\n`,
      "plugins/cache-probe/package.json": JSON.stringify({ name: "cache-probe", version: "1.0.0" }),
      "plugins/cache-probe/gatsby-node.js": PLUGIN,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  // (no heap restart: the spawned process is the build, which a test kills)
  const env = (run: string, extra: Record<string, string>) => ({
    ...process.env,
    LITTLE_GATSBY_SILENT: "",
    LITTLE_GATSBY_HEAP_LIMIT: "off",
    CI: "1",
    CACHE_PROBE_RUN: run,
    ...extra,
  })
  const build = (run: string, extra: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: env(run, extra),
    })
    return { status, output: stdout + stderr }
  }
  const entry = (run: string, api: string) => readTrace(site, run).find((e) => e.api === api)
  const marker = () => path.join(site, ".cache", UNSYNCED_MARKER)
  const markedInThisBoot = () => sameBoot(JSON.parse(fs.readFileSync(marker(), "utf8")).boot)
  const deleted = "The cache has been deleted, this run starts without it: the system restarted"
  const page = (pagePath: string, file = "index.html") => path.join(site, "public", pagePath, file)

  it("marks .cache as unsynced until a build succeeds or develop stops, also after a failed build", async () => {
    const first = build("1", { CACHE_PROBE_ITEMS: "1,2" })
    expect(first.status, first.output).toBe(0)
    // (before plugins run)
    expect(entry("1", "onPreInit").unsynced).toBe(true)
    expect(fs.existsSync(marker())).toBe(false)
    // (the plugin cache was closed before .cache was synced: its WAL is in the database file)
    expect(fs.existsSync(path.join(site, ".cache/caches.sqlite-wal"))).toBe(false)
    const failed = build("2", { CACHE_PROBE_ITEMS: "1,2,3", CACHE_PROBE_FAIL: "1" })
    expect(failed.status, failed.output).not.toBe(0)
    expect(markedInThisBoot()).toBe(true)
    // (SIGTERM: develop persists its nodes and caches, then exits)
    const child = spawn(process.execPath, [bin, "develop", "-H", "127.0.0.1", "-p", "0"], {
      cwd: site,
      env: env("3", { CACHE_PROBE_ITEMS: "1,2,3" }),
    })
    let output = ""
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (d) => (output += String(d)))
    try {
      await waitForOutput(child, "/___graphql", "develop")
    } finally {
      await stopProcess(child)
    }
    // (the failed build's marker is of this boot: the cache is kept)
    expect(output).not.toContain(deleted)
    expect(entry("3", "onPluginInit").token).toBe("1")
    expect(fs.existsSync(marker())).toBe(false)
  })

  it("keeps .cache after a build of this boot was killed", async () => {
    expect(build("4", { CACHE_PROBE_ITEMS: "1,2,3" }).status).toBe(0)
    const child = spawn(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "ignore",
      env: env("5", { CACHE_PROBE_ITEMS: "1,2,3,4", CACHE_PROBE_HANG: "1" }),
    })
    const exited = new Promise((resolve) => child.once("exit", resolve))
    for (let i = 0; i < 600 && !entry("5", "createPages"); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    // (after the cache's write-behind (2 s) committed what sourceNodes wrote)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    child.kill("SIGKILL")
    await exited
    expect(markedInThisBoot()).toBe(true)
    // the OS still has the killed build's writes: kept (what it did not commit is reverted)
    const kept = build("6", { CACHE_PROBE_ITEMS: "1,2,3,4" })
    expect(kept.status, kept.output).toBe(0)
    expect(kept.output).not.toContain(deleted)
    expect(kept.output).toContain("Reverted 3 plugin cache entries")
    expect(entry("6", "onPluginInit").token).toBe("4")
    expect(entry("6", "sourceNodes").restored).toBe(3)
    expect(fs.existsSync(marker())).toBe(false)
  })

  it.each([
    ["single", false, "a", JSON.stringify({ boot: "another boot", time: 0 })],
    ["single", true, "b", JSON.stringify({ boot: "another boot", time: 0 })],
    ["partitioned", true, "c", '{"boot":"f5d'],
  ])(
    "deletes .cache after a marker of another boot or a torn one (%s layout, torn files: %s): the cold build is correct",
    (layout, torn, id, content) => {
      const items = (list: string) => ({
        LITTLE_GATSBY_CACHE_LAYOUT: layout,
        CACHE_PROBE_ITEMS: list,
        CACHE_PROBE_PAGES: "1",
      })
      for (const dir of [".cache", "public"])
        fs.rmSync(path.join(site, dir), { recursive: true, force: true })
      const warm = build(`${id}1`, items("1,2,3"))
      expect(warm.status, warm.output).toBe(0)
      expect(fs.existsSync(page("item/3"))).toBe(true)
      // the system went down while a run wrote, or after it failed: its files may be older or
      // newer than each other (well-formed), or torn
      fs.writeFileSync(marker(), content)
      // (a plugin's own files, which a changed cache key keeps)
      const own = path.join(site, ".cache/cache-probe/download.bin")
      fs.mkdirSync(path.dirname(own), { recursive: true })
      fs.writeFileSync(own, Buffer.alloc(4096))
      if (torn) {
        const files = (dir: string) =>
          fs.readdirSync(path.join(site, dir), { recursive: true, withFileTypes: true })
        for (const dir of [".cache/data/logfile", ".cache/caches-lsm"].filter((d) =>
          fs.existsSync(path.join(site, d)),
        ))
          for (const e of files(dir).filter((e) => e.isFile())) {
            const file = path.join(e.parentPath, e.name)
            fs.truncateSync(file, fs.statSync(file).size >> 1)
          }
        if (layout === "single") fs.truncateSync(path.join(site, ".cache/caches.sqlite"), 8192)
      }
      fs.truncateSync(page(""), 0)
      // (NUL blocks between the page-data's prefix and its tail)
      const pageData = page("page-data/index", "page-data.json")
      const text = fs.readFileSync(pageData, "utf8")
      const bytes = Buffer.from(text)
      bytes.fill(0, text.indexOf('"result":') + 9, text.lastIndexOf(',"staticQueryHashes":'))
      fs.writeFileSync(pageData, bytes)

      // (item 3 was deleted upstream)
      const cold = build(`${id}2`, items("1,2,4,5"))
      expect(cold.status, cold.output).toBe(0)
      expect(cold.output.split(deleted).length - 1, cold.output).toBe(1)
      expect(cold.output).not.toContain("No nodes were restored")
      // (the source plugin fetches everything again, not only what changed since its token, and
      // the nodes are not restored)
      expect(entry(`${id}2`, "onPluginInit").token).toBeUndefined()
      expect(entry(`${id}2`, "sourceNodes").restored).toBe(0)
      expect(entry(`${id}2`, "createPages").items).toEqual([1, 2, 4, 5])
      // every page rendered again, and the files of the page that is gone removed
      expect(fs.readFileSync(page(""), "utf8")).toContain("Home")
      expect(JSON.parse(fs.readFileSync(pageData, "utf8")).result).toEqual({ pageContext: {} })
      expect(fs.existsSync(page("item/4"))).toBe(true)
      expect(fs.existsSync(page("item/3"))).toBe(false)
      expect(fs.existsSync(own)).toBe(false)
      expect(fs.existsSync(marker())).toBe(false)
    },
  )
})

/**
 * a plugin that writes to the cache in createPages and onPostBuild (main thread) and in a resolver
 * (static query: main thread, page queries: query workers or the main thread)
 */
const WRITER = `
const fs = require("fs")
const path = require("path")
const { isMainThread } = require("worker_threads")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.onPluginInit = async ({ cache }) => {
  if (!isMainThread) return
  const keys = ["pages", "resolved-1", "resolved-0", "postBuild"]
  const [pages, page, staticQuery, postBuild] = await Promise.all(keys.map((key) => cache.get(key)))
  log({ api: "onPluginInit", pages, page, staticQuery, postBuild })
}
exports.createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { resolved(i: Int!): String }")
}
exports.createResolvers = ({ createResolvers, cache }) => {
  createResolvers({ Query: { resolved: { resolve: async (_, { i }) => {
    log({ api: "resolver", i, mainThread: isMainThread })
    await cache.set("resolved-" + i, run)
    return run
  } } } })
}
exports.createPages = async ({ actions, cache }) => {
  await cache.set("pages", run)
  // (the run in the context: the page queries run again in every build)
  const component = path.resolve("src/templates/page.js")
  for (let i = 1; i <= 4; i++) actions.createPage({ path: "/p/" + i, component, context: { i, run } })
}
exports.onPostBuild = async ({ cache }) => {
  await cache.set("postBuild", run)
  if (process.env.CACHE_PROBE_FAIL) {
    // (after the cache's write-behind (2 s) committed it)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    throw new Error("cache-probe: failing build")
  }
}
`

describe("e2e: plugin cache writes of queries", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["cache-writer"] }\n`,
      "plugins/cache-writer/package.json": JSON.stringify({
        name: "cache-writer",
        version: "1.0.0",
      }),
      "plugins/cache-writer/gatsby-node.js": WRITER,
      "src/templates/page.js": `import { graphql, useStaticQuery } from "gatsby"
export default function Page({ data }) {
  const staticData = useStaticQuery(graphql\`{ resolved(i: 0) }\`)
  return <p>{data.resolved + staticData.resolved}</p>
}
export const query = graphql\`query ($i: Int!) { resolved(i: $i) }\`
`,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const build = (run: string, env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        LITTLE_GATSBY_SILENT: "",
        CI: "1",
        CACHE_PROBE_RUN: run,
        LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
        LITTLE_GATSBY_RENDER_WORKERS: "2",
        ...env,
      },
    })
    return { status, output: stdout + stderr }
  }
  const trace = (run: string) =>
    fs
      .readFileSync(path.join(site, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.run === run)

  /** where the resolver ran for each `i` (0: the static query) */
  const resolvers = (run: string) =>
    Object.fromEntries(
      trace(run)
        .filter((entry) => entry.api === "resolver")
        .map((entry) => [entry.i, entry.mainThread]),
    )

  it("keeps what the queries of a failed build wrote in query workers", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    // the next build fails after its queries wrote to the cache
    const failed = build("2", { CACHE_PROBE_FAIL: "1" })
    expect(failed.status, failed.output).not.toBe(0)
    expect(resolvers("2")).toEqual({ 0: true, 1: false, 2: false, 3: false, 4: false })

    const next = build("3")
    expect(next.status, next.output).toBe(0)
    // createPages and the static query wrote before the nodes for the workers were persisted:
    // committed with them. The page queries' writes are permanent once written, onPostBuild's is
    // reverted.
    expect(trace("3").find((entry) => entry.api === "onPluginInit")).toEqual({
      run: "3",
      api: "onPluginInit",
      pages: "2",
      page: "2",
      staticQuery: "2",
      postBuild: "1",
    })
    expect(next.output).toContain(
      "Reverted 1 plugin cache entry written after the last run that saved its nodes",
    )
  })

  it("keeps what the queries of a failed build wrote in the main thread, reverts the rest", () => {
    const mainThread = { LITTLE_GATSBY_PARALLEL_QUERIES: "false" }
    const first = build("4", mainThread)
    expect(first.status, first.output).toBe(0)
    const failed = build("5", { ...mainThread, CACHE_PROBE_FAIL: "1" })
    expect(failed.status, failed.output).not.toBe(0)
    expect(resolvers("5")).toEqual({ 0: true, 1: true, 2: true, 3: true, 4: true })

    const next = build("6", mainThread)
    expect(next.status, next.output).toBe(0)
    // nothing was persisted before the queries: createPages' write is reverted too
    expect(trace("6").find((entry) => entry.api === "onPluginInit")).toEqual({
      run: "6",
      api: "onPluginInit",
      pages: "4",
      page: "5",
      staticQuery: "5",
      postBuild: "4",
    })
    expect(next.output).toContain(
      "Reverted 2 plugin cache entries written after the last run that saved its nodes",
    )
  })
})

/**
 * a plugin whose resolver memo names the output of a job it doesn't wait for (like remark's HTML with
 * gatsby-remark-images' srcset, which gatsby-plugin-sharp's createJobV2 writes)
 */
const IMAGES = `
const fs = require("fs")
const path = require("path")
const { isMainThread } = require("worker_threads")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { image(name: String!): String }")
}
exports.createResolvers = ({ createResolvers, cache, actions }) => {
  createResolvers({ Query: { image: { resolve: async (_, { name }) => {
    const memo = await cache.get(name)
    log({ api: "resolver", name, mainThread: isMainThread, hit: Boolean(memo) })
    if (memo) return memo
    // (the build waits for its jobs after onPostBuild)
    const outputDir = path.resolve("public/static")
    actions.createJobV2({ name: "COPY", inputPaths: [path.resolve("images", name)], outputDir, args: { name } })
    await cache.set(name, "/static/" + name)
    return "/static/" + name
  } } } })
}
exports.createPages = ({ actions }) => {
  // (the run in the context: the page queries run again in every build)
  const component = path.resolve("src/templates/image.js")
  for (const name of process.env.CACHE_PROBE_IMAGES.split(","))
    actions.createPage({ path: "/" + name, component, context: { name, run } })
}
exports.onPostBuild = () => {
  if (process.env.CACHE_PROBE_FAIL) throw new Error("cache-probe: failing build")
}
`

const IMAGES_WORKER = `
const fs = require("fs")
const path = require("path")
exports.COPY = async ({ inputPaths, outputDir, args }) => {
  // (the failing build ends first)
  if (process.env.CACHE_PROBE_FAIL) await new Promise(() => {})
  fs.mkdirSync(outputDir, { recursive: true })
  fs.copyFileSync(inputPaths[0].path, path.join(outputDir, args.name))
}
`

describe("e2e: plugin cache memos that name a job's output", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["images"] }\n`,
      "plugins/images/package.json": JSON.stringify({ name: "images", version: "1.0.0" }),
      "plugins/images/gatsby-node.js": IMAGES,
      "plugins/images/gatsby-worker.js": IMAGES_WORKER,
      "images/a.txt": "a",
      "images/b.txt": "b",
      "src/templates/image.js": `import { graphql } from "gatsby"
export default function Image({ data }) {
  return <img src={data.image} />
}
export const query = graphql\`query ($name: String!) { image(name: $name) }\`
`,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const build = (run: string, env: Record<string, string>) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", CACHE_PROBE_RUN: run, ...env },
    })
    return { status, output: stdout + stderr }
  }
  const resolver = (run: string, name: string) =>
    readTrace(site, run).find((entry) => entry.api === "resolver" && entry.name === name)
  const image = (name: string) => path.join(site, "public/static", name)

  const paths = {
    "query workers": {
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
    },
    "the main thread": { LITTLE_GATSBY_PARALLEL_QUERIES: "false" },
  }
  for (const [where, env] of Object.entries(paths))
    it(`runs the job of a failed build again (queries in ${where})`, () => {
      for (const dir of [".cache", "public"])
        fs.rmSync(path.join(site, dir), { recursive: true, force: true })
      const first = build(`${where} 1`, { ...env, CACHE_PROBE_IMAGES: "a.txt" })
      expect(first.status, first.output).toBe(0)
      // a new image: the build fails before its job ended
      const images = { ...env, CACHE_PROBE_IMAGES: "a.txt,b.txt" }
      const failed = build(`${where} 2`, { ...images, CACHE_PROBE_FAIL: "1" })
      expect(failed.status, failed.output).not.toBe(0)
      expect(resolver(`${where} 2`, "b.txt")).toMatchObject({
        hit: false,
        mainThread: where === "the main thread",
      })
      expect(fs.existsSync(image("b.txt"))).toBe(false)

      const next = build(`${where} 3`, images)
      expect(next.status, next.output).toBe(0)
      // the memo that names the missing output was reverted: the job runs again (the main thread
      // waits for its jobs, query workers don't wait for theirs)
      expect(resolver(`${where} 3`, "b.txt")).toMatchObject({ hit: false })
      if (where === "the main thread") expect(fs.readFileSync(image("b.txt"), "utf8")).toBe("b")
      // (what the successful build wrote is kept)
      expect(resolver(`${where} 3`, "a.txt")).toMatchObject({ hit: true })
    })
})

/**
 * a static query that creates a job (main thread, before the page queries) and page queries that
 * memoize in the cache (query workers): a memo may be derived from one that names the job's output,
 * so the workers log their writes from then on too (they share the build's job mark)
 */
const STATIC_JOB = `
const fs = require("fs")
const path = require("path")
const { isMainThread } = require("worker_threads")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { image: String, memo(i: Int!): String }")
}
exports.createResolvers = ({ createResolvers, cache, actions }) => {
  createResolvers({ Query: {
    image: { resolve: () => {
      if (!process.env.CACHE_PROBE_JOB) return null
      log({ api: "job", mainThread: isMainThread })
      const outputDir = path.resolve("public/static")
      actions.createJobV2({ name: "COPY", inputPaths: [path.resolve("images/s.txt")], outputDir, args: { name: "s.txt" } })
      return "/static/s.txt"
    } },
    memo: { resolve: async (_, { i }) => {
      log({ api: "memo", i, mainThread: isMainThread, before: (await cache.get("memo-" + i)) ?? null })
      await cache.set("memo-" + i, run)
      return run
    } },
  } })
}
exports.createPages = ({ actions }) => {
  // (the run in the context: the page queries run again in every build)
  const component = path.resolve("src/templates/memo.js")
  for (let i = 1; i <= 4; i++) actions.createPage({ path: "/memo/" + i, component, context: { i, run } })
}
exports.onPostBuild = () => {
  if (process.env.CACHE_PROBE_FAIL) throw new Error("cache-probe: failing build")
}
`

describe("e2e: plugin cache writes of query workers after a job in the main thread", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["static-job"] }\n`,
      "plugins/static-job/package.json": JSON.stringify({ name: "static-job", version: "1.0.0" }),
      "plugins/static-job/gatsby-node.js": STATIC_JOB,
      "plugins/static-job/gatsby-worker.js": IMAGES_WORKER,
      "images/s.txt": "s",
      "src/templates/memo.js": `import { graphql, useStaticQuery } from "gatsby"
export default function Memo({ data }) {
  const staticData = useStaticQuery(graphql\`{ image }\`)
  return <p>{data.memo + staticData.image}</p>
}
export const query = graphql\`query ($i: Int!) { memo(i: $i) }\`
`,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const build = (run: string, env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        LITTLE_GATSBY_SILENT: "",
        CI: "1",
        CACHE_PROBE_RUN: run,
        LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
        LITTLE_GATSBY_RENDER_WORKERS: "2",
        ...env,
      },
    })
    return { status, output: stdout + stderr }
  }
  const entries = (run: string, api: string) =>
    readTrace(site, run).filter((entry) => entry.api === api)

  it("reverts what the query workers of a failed build wrote after its job", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    // the build creates a job and fails before it ended
    const env = { CACHE_PROBE_JOB: "1", CACHE_PROBE_FAIL: "1", LITTLE_GATSBY_VERBOSE: "1" }
    const failed = build("2", env)
    expect(failed.status, failed.output).not.toBe(0)
    expect(failed.output).toContain("query workers: 2,")
    // (the job in the main thread, the memos in the query workers)
    expect(entries("2", "job").map((e) => e.mainThread)).toEqual([true])
    expect(entries("2", "memo").map((e) => e.mainThread)).toEqual([false, false, false, false])

    const next = build("3")
    expect(next.status, next.output).toBe(0)
    // the query workers logged their writes once the main thread had created the job: reverted
    expect(entries("3", "memo").map((e) => e.before)).toEqual(["1", "1", "1", "1"])
    expect(next.output).toContain(
      "Reverted 4 plugin cache entries written after the last run that saved its nodes",
    )
  })
})

describe("e2e: plugin cache without public/", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": PUBLIC_CONFIG,
      "plugins/public-probe/package.json": JSON.stringify({
        name: "public-probe",
        version: "1.0.0",
      }),
      "plugins/public-probe/gatsby-node.js": PUBLIC_PLUGIN,
    })
  })
  afterAll(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const entry = (run: string, api: string) => readTrace(site, run).find((e) => e.api === api)
  const copiedFile = () => path.join(site, "public/static/doc.txt")
  const message = "an incomplete cache (public is missing or empty)"

  it("deletes the cache when public/ is missing or empty, a warm build keeps it", () => {
    buildSite(site, "1")
    expect(entry("1", "createPages").copied).toBeUndefined()
    expect(fs.readFileSync(copiedFile(), "utf8")).toBe("1")
    buildSite(site, "2")
    expect(entry("2", "sourceNodes")).toMatchObject({ restored: 1, token: "1" })
    expect(entry("2", "createPages").copied).toBe("1")
    // e.g. a CI or Docker cache of .cache only: the plugin's cache hit would skip the file
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    expect(buildSite(site, "3", { LITTLE_GATSBY_SILENT: "" })).toContain(message)
    // nodes and plugin caches are gone (as with a changed cache key)
    expect(entry("3", "sourceNodes")).toMatchObject({ restored: 0 })
    expect(entry("3", "sourceNodes").token).toBeUndefined()
    expect(entry("3", "createPages").copied).toBeUndefined()
    expect(fs.readFileSync(copiedFile(), "utf8")).toBe("3")
    // and kept again by the next build
    buildSite(site, "4")
    expect(entry("4", "sourceNodes")).toMatchObject({ restored: 1, token: "3" })
    expect(entry("4", "createPages").copied).toBe("3")
    // an empty public/ counts as missing (e.g. a new or pruned BuildKit cache mount for public)
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    fs.mkdirSync(path.join(site, "public"))
    expect(buildSite(site, "5", { LITTLE_GATSBY_SILENT: "" })).toContain(message)
    expect(entry("5", "sourceNodes")).toMatchObject({ restored: 0 })
    expect(entry("5", "sourceNodes").token).toBeUndefined()
    expect(entry("5", "createPages").copied).toBeUndefined()
    expect(fs.readFileSync(copiedFile(), "utf8")).toBe("5")
  })

  it("bootstrap creates public/static, so develop's next start keeps the cache", () => {
    for (const dir of [".cache", "public"])
      fs.rmSync(path.join(site, dir), { recursive: true, force: true })
    // develop's bootstrap and its persistState on close, without the server (no createPages)
    const start = (run: string) =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { bootstrap, persistState } = await import(${JSON.stringify(
            pathToFileURL(path.join(pkgDir, "dist/node/bootstrap.js")).href,
          )})
await bootstrap({ directory: process.cwd(), command: "develop", skipPages: true })
await persistState()
process.exit(0)`,
        ],
        {
          cwd: site,
          stdio: "pipe",
          env: {
            ...process.env,
            NODE_ENV: "development",
            LITTLE_GATSBY_SILENT: "1",
            CACHE_PROBE_RUN: run,
          },
        },
      )
    start("d1")
    expect(entry("d1", "sourceNodes").token).toBeUndefined()
    expect(fs.readdirSync(path.join(site, "public"))).toEqual(["static"])
    // the next start does not find the cache incomplete
    start("d2")
    expect(entry("d2", "sourceNodes")).toMatchObject({ restored: 1, token: "d1" })
  })
})

describe("e2e: datastore without load()", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["cache-probe"] }\n`,
      "plugins/cache-probe/package.json": JSON.stringify({ name: "cache-probe", version: "1.0.0" }),
      "plugins/cache-probe/gatsby-node.js": PLUGIN,
    })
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

  it("does not warn when an incomplete cache (public/ missing or empty) was deleted", () => {
    useStripConfig()
    clean()
    expect(buildWarnings("load,persist")).toEqual([])
    for (const emptyPublic of [false, true]) {
      fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
      if (emptyPublic) fs.mkdirSync(path.join(site, "public"))
      const output = build("load,persist")
      expect(output.some((line) => line.includes("an incomplete cache"))).toBe(true)
      expect(warningsIn(output)).toEqual([])
      // the caches of that run are kept for the next one
      expect(buildWarnings("load,persist")).toHaveLength(1)
    }
  })
})
