import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { closeCaches, getCache, openBuiltinSqlite, setCacheRoot } from "../src/node/cache"
import { freePort, waitForOutput } from "./e2e-helpers"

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

exports.onPreInit = () => {
  log({ api: "onPreInit", unsynced: fs.existsSync(path.join(process.cwd(), ".cache/caches.sqlite.unsynced")) })
  if (process.env.CACHE_PROBE_PREINIT_FAIL) throw new Error("cache-probe: onPreInit fails")
}
exports.onPluginInit = async ({ cache }) => {
  log({ api: "onPluginInit", token: await cache.get("token") })
  await cache.set("init", run)
}
exports.sourceNodes = async ({ cache, actions, getNodesByType, createContentDigest }) => {
  log({ api: "sourceNodes", init: await cache.get("init"), restored: getNodesByType("Item").length })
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
  const build = (run: string, settings = "") => {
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
  const damagedWarning = "The plugin cache is damaged and is deleted at the next start"
  const deletedWarning = "The plugin cache was damaged and has been deleted"
  const occurrences = (output: string, text: string) => output.split(text).length - 1

  it("reads damaged pages as misses, and deletes the database at the next start", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    expect(resolvers("1")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    damagePages()

    const damaged = build("2")
    expect(damaged.status, damaged.output).toBe(0)
    const { count, hits, mainThread } = resolvers("2")
    expect({ count, mainThread }).toEqual({ count: 200, mainThread: 0 })
    expect(hits).toBeGreaterThan(100)
    expect(hits).toBeLessThan(200)
    expectPages()
    // (found by the query workers: once, by the one that recorded it)
    expect(occurrences(damaged.output, damagedWarning), damaged.output).toBe(1)
    expect(damaged.output).toMatch(
      new RegExp(`${damagedWarning}\\. .*: database disk image is malformed`),
    )
    expect(damaged.output).not.toContain(deletedWarning)
    expect(fs.readFileSync(`${file()}.damaged`, "utf8")).toBe("database disk image is malformed")

    const next = build("3")
    expect(next.status, next.output).toBe(0)
    expect(resolvers("3")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    expectPages()
    expect(next.output.match(new RegExp(deletedWarning, "g"))).toHaveLength(1)
    expect(next.output).toContain(
      `${deletedWarning}, plugins compute what they had cached again: database disk image is malformed`,
    )
    expect(next.output).not.toContain(damagedWarning)
    expect(fs.existsSync(`${file()}.damaged`)).toBe(false)
  })

  it("deletes a database that can't be opened at the start, the query workers use the new one", () => {
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(file() + suffix, { force: true })
    fs.writeFileSync(file(), crypto.randomBytes(8192))
    const { status, output } = build("4")
    expect(status, output).toBe(0)
    expect(output).toContain(
      `${deletedWarning}, plugins compute what they had cached again: file is not a database`,
    )
    expect(output).not.toContain("The plugin cache could not be opened")
    expect(resolvers("4")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    expectPages()
    const warm = build("5")
    expect(warm.status, warm.output).toBe(0)
    expect(resolvers("5")).toEqual({ count: 200, hits: 200, mainThread: 0 })
    expect(warm.output).not.toContain("plugin cache")
  })

  it("replaces a database the main thread finds damaged while sourcing, the queries read this build's settings", () => {
    const first = build("6", "1")
    expect(first.status, first.output).toBe(0)
    expectPages("1")
    damagePages()
    // (the source plugin reads its entries: damaged pages)
    const damaged = build("7", "2")
    expect(damaged.status, damaged.output).toBe(0)
    expect(occurrences(damaged.output, deletedWarning), damaged.output).toBe(1)
    expect(damaged.output).toContain(
      `${deletedWarning}, plugins compute what they had cached again: database disk image is malformed`,
    )
    expect(damaged.output).not.toContain(damagedWarning)
    expect(fs.existsSync(`${file()}.damaged`)).toBe(false)
    // the settings written while sourcing, in the new database: not those of the build before
    expectPages("2")
    expect(resolvers("7")).toEqual({ count: 200, hits: 0, mainThread: 0 })
    const next = build("8", "3")
    expect(next.status, next.output).toBe(0)
    expect(next.output).not.toContain("plugin cache")
    expectPages("3")
    expect(resolvers("8")).toEqual({ count: 200, hits: 200, mainThread: 0 })
  })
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
    // createPages wrote before the nodes for the workers were persisted: committed with them. The
    // queries' writes are permanent once written, onPostBuild's is reverted.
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

  it("reverts what develop's queries wrote when it stopped without saving its nodes", async () => {
    const mainThread = { LITTLE_GATSBY_PARALLEL_QUERIES: "false" }
    const first = build("7", mainThread)
    expect(first.status, first.output).toBe(0)
    const port = await freePort()
    const child = spawn(process.execPath, [bin, "develop", "-H", "127.0.0.1", "-p", String(port)], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", CACHE_PROBE_RUN: "8" },
    })
    const exited = new Promise((resolve) => child.once("exit", resolve))
    try {
      // (the static query ran while it started)
      await waitForOutput(child, "/___graphql", "dev server")
      const res = await fetch(`http://127.0.0.1:${port}/page-data/p/1/page-data.json`)
      expect((await res.json()).result.data).toEqual({ resolved: "8" })
      // (after the cache's write-behind (2 s) committed the queries' writes)
      await new Promise((resolve) => setTimeout(resolve, 2500))
    } finally {
      // a crash: its nodes are not saved
      child.kill("SIGKILL")
      await exited
    }
    expect(resolvers("8")).toEqual({ 0: true, 1: true })

    const next = build("9", mainThread)
    expect(next.status, next.output).toBe(0)
    // (unlike gatsby build's: a refresh can source nodes while develop's queries run)
    expect(trace("9").find((entry) => entry.api === "onPluginInit")).toEqual({
      run: "9",
      api: "onPluginInit",
      pages: "7",
      page: "7",
      staticQuery: "7",
      postBuild: "7",
    })
    expect(next.output).toContain(
      "Reverted 3 plugin cache entries written after the last run that saved its nodes",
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

describe("e2e: plugin cache when the system goes down", () => {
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

  const env = (run: string, extra: Record<string, string>) => ({
    ...process.env,
    LITTLE_GATSBY_SILENT: "",
    CI: "1",
    // (the CLI doesn't restart Node with a heap limit: the spawned process is the build that
    // writes the marker, and SIGKILL reaches it)
    LITTLE_GATSBY_HEAP_LIMIT: "off",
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
  const marker = () => path.join(site, ".cache/caches.sqlite.unsynced")
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 600 && !done(); i++) await new Promise((r) => setTimeout(r, 100))
    expect(done()).toBe(true)
  }

  it("marks a run's writes as unsynced until a build or develop ends, also a failed build", async () => {
    const first = build("1", { CACHE_PROBE_ITEMS: "1,2" })
    expect(first.status, first.output).toBe(0)
    expect(entry("1", "onPreInit").unsynced).toBe(true)
    expect(fs.existsSync(marker())).toBe(false)
    const failed = build("2", { CACHE_PROBE_ITEMS: "1,2", CACHE_PROBE_FAIL: "1" })
    expect(failed.status, failed.output).not.toBe(0)
    expect(entry("2", "onPreInit").unsynced).toBe(true)
    expect(fs.existsSync(marker())).toBe(false)

    const port = await freePort()
    const child = spawn(process.execPath, [bin, "develop", "-H", "127.0.0.1", "-p", String(port)], {
      cwd: site,
      stdio: "pipe",
      env: env("3", { CACHE_PROBE_ITEMS: "1,2" }),
    })
    const exited = new Promise((resolve) => child.once("exit", resolve))
    try {
      await waitForOutput(child, "/___graphql", "dev server")
      expect(JSON.parse(fs.readFileSync(marker(), "utf8")).pid).toBe(child.pid)
    } finally {
      // (Ctrl+C or SIGTERM: develop saves its nodes and caches, then exits)
      child.kill("SIGTERM")
      await exited
    }
    expect(fs.existsSync(marker())).toBe(false)
    expect(build("4", { CACHE_PROBE_ITEMS: "1,2" }).status).toBe(0)
    expect(entry("4", "onPluginInit").token).toBe("3")
  })

  it("ends the run when build() returns and when develop's server closes (programmatic API)", async () => {
    const port = await freePort()
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs"
const { build, develop } = await import(${JSON.stringify(
          pathToFileURL(path.join(pkgDir, "dist/node/index.js")).href,
        )})
const marked = () => fs.existsSync(".cache/caches.sqlite.unsynced")
await build({ directory: process.cwd() })
const afterBuild = marked()
const server = await develop({ directory: process.cwd(), host: "127.0.0.1", port: ${port} })
const developing = marked()
await server.close()
console.log("RESULT " + JSON.stringify({ afterBuild, developing, afterClose: marked() }))
process.exit(0)`,
      ],
      { cwd: site, encoding: "utf8", env: env("api", { LITTLE_GATSBY_SILENT: "1" }) },
    )
    expect(JSON.parse(out.slice(out.indexOf("RESULT ") + 7))).toEqual({
      afterBuild: false,
      developing: true,
      afterClose: false,
    })
  })

  it("keeps the plugin cache after a run of this boot was killed, deletes it after one of another boot", async () => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    expect(build("5", { CACHE_PROBE_ITEMS: "1,2,3" }).status).toBe(0)
    // killed while it runs (init, token and since = 4 written, its nodes not saved)
    const child = spawn(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "ignore",
      env: env("6", { CACHE_PROBE_ITEMS: "1,2,3,4", CACHE_PROBE_HANG: "1" }),
    })
    const exited = new Promise((resolve) => child.once("exit", resolve))
    await until(() => fs.existsSync(path.join(site, "trace.jsonl")) && !!entry("6", "createPages"))
    // (after the cache's write-behind (2 s) committed what sourceNodes wrote)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    child.kill("SIGKILL")
    await exited
    expect(JSON.parse(fs.readFileSync(marker(), "utf8")).pid).toBe(child.pid)
    // the OS still has the killed build's writes: kept (and its uncommitted writes reverted)
    const kept = build("7", { CACHE_PROBE_ITEMS: "1,2,3,4" })
    expect(kept.status, kept.output).toBe(0)
    expect(kept.output).not.toContain("The cache is deleted")
    expect(kept.output).toContain("Reverted 3 plugin cache entries")
    expect(entry("7", "onPluginInit").token).toBe("5")
    expect(entry("7", "sourceNodes").restored).toBe(3)
    expect(entry("7", "createPages").items).toEqual([1, 2, 3, 4])
    expect(fs.existsSync(marker())).toBe(false)

    // a run of another boot did not finish: its writes may not have reached the disk (e.g. a page
    // whose file came back empty)
    fs.writeFileSync(marker(), JSON.stringify({ boot: "another boot", pid: 1234 }))
    const page = path.join(site, "public/index.html")
    fs.truncateSync(page, 0)
    const deleted = build("8", { CACHE_PROBE_ITEMS: "1,2,3,4,5" })
    expect(deleted.status, deleted.output).toBe(0)
    expect(deleted.output.match(/The cache is deleted: process 1234 wrote/g)).toEqual([
      "The cache is deleted: process 1234 wrote",
    ])
    expect(deleted.output).toContain("and the system has restarted since")
    // (the source plugin fetches everything again, not only what changed since its token, and the
    // nodes, whose files were not synced either, are not restored)
    expect(entry("8", "onPluginInit").token).toBeUndefined()
    expect(entry("8", "sourceNodes").init).toBe("8")
    expect(entry("8", "sourceNodes").restored).toBe(0)
    expect(entry("8", "createPages").items).toEqual([1, 2, 3, 4, 5])
    // (the pages are rendered again)
    expect(fs.statSync(page).size).toBeGreaterThan(0)
    expect(fs.existsSync(marker())).toBe(false)
  })

  it("deletes the nodes after a run of another boot also when the next start fails early", () => {
    expect(build("9", { CACHE_PROBE_ITEMS: "1,2,3" }).status).toBe(0)
    fs.writeFileSync(marker(), JSON.stringify({ boot: "another boot", pid: 1234 }))
    // (e.g. a source plugin's option check fails: an environment variable is gone after the reboot)
    const failed = build("10", { CACHE_PROBE_ITEMS: "1,2,3", CACHE_PROBE_PREINIT_FAIL: "1" })
    expect(failed.status, failed.output).not.toBe(0)
    expect(failed.output).toContain("The cache is deleted: process 1234 wrote")
    expect(entry("10", "onPluginInit")).toBeUndefined()
    // (this run's marker removed when it exited: the next start trusts the cache)
    expect(fs.existsSync(marker())).toBe(false)
    const next = build("11", { CACHE_PROBE_ITEMS: "1,2,3" })
    expect(next.status, next.output).toBe(0)
    expect(next.output).not.toContain("The cache is deleted")
    expect(entry("11", "onPluginInit").token).toBeUndefined()
    expect(entry("11", "sourceNodes").restored).toBe(0)
    expect(entry("11", "createPages").items).toEqual([1, 2, 3])
  })
})
