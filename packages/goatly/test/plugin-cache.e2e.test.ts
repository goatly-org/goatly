import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createSelfContainedNodeCodec } from "../src/node/datastore/codec"
import { removeSite } from "./e2e-helpers"

/**
 * The plugin cache (`cache`) over several builds of a small site whose local plugin records what it
 * reads from the cache in each API (in trace.jsonl).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")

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
    // (after the cache's write-behind (2 s) wrote what sourceNodes wrote into the run's file)
    await written("since")
    throw new Error("cache-probe: failing build")
  }
}
/** waits until \`key\` is in a cache file that is not committed (the run's): uncommittedValues() */
async function written(key) {
  const { DatabaseSync } = require("node:sqlite")
  const lsm = path.join(process.cwd(), ".cache/caches-lsm")
  const query = (file, sql, ...args) => {
    const db = new DatabaseSync(path.join(lsm, file), { readOnly: true })
    try {
      return db.prepare(sql).all(...args)
    } finally {
      db.close()
    }
  }
  const has = () => {
    try {
      return query("meta.sqlite", "SELECT file FROM files WHERE committed = 0").some(
        ({ file }) =>
          query(file, "SELECT 1 FROM cache WHERE name = ? AND key = ? AND tombstone = 0", "cache-probe", key).length > 0,
      )
    } catch {
      return false // (a file not written yet)
    }
  }
  for (const end = Date.now() + 30_000; !has(); ) {
    if (Date.now() > end) throw new Error("cache-probe: " + key + " was not written")
    await new Promise((resolve) => setTimeout(resolve, 50))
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-plugin-cache-"))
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
    env: { ...process.env, GOATLY_SILENT: "1", CACHE_PROBE_RUN: run, ...env },
  })
/**
 * The values of a key in the run files of runs that did not commit (the next start discards them:
 * other processes never read them)
 */
const uncommittedValues = async (site: string, name: string, key: string) => {
  // (without the ExperimentalWarning of Node 22, as goatly loads it: it would end up in the output)
  const emitWarning = process.emitWarning
  process.emitWarning = ((warning: unknown, ...args: unknown[]) => {
    if (String((warning as Error)?.message ?? warning).includes("SQLite")) return
    return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...args)
  }) as typeof process.emitWarning
  let DatabaseSync: typeof import("node:sqlite").DatabaseSync
  try {
    ;({ DatabaseSync } = await import("node:sqlite"))
  } finally {
    process.emitWarning = emitWarning
  }
  const lsm = path.join(site, ".cache/caches-lsm")
  const meta = new DatabaseSync(path.join(lsm, "meta.sqlite"), { readOnly: true })
  const files = meta.prepare("SELECT file FROM files WHERE committed = 0").all()
  meta.close()
  const codec = createSelfContainedNodeCodec()
  return files.flatMap(({ file }: any) => {
    const db = new DatabaseSync(path.join(lsm, file), { readOnly: true })
    try {
      return db
        .prepare("SELECT value FROM cache WHERE name = ? AND key = ? AND tombstone = 0")
        .all(name, key)
        .map((row: any) => codec.unpack(Buffer.from(row.value as Uint8Array)))
    } finally {
      db.close()
    }
  })
}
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
    if (site) removeSite(site)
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
      // the bundler's process (see below)
      "onPluginInit",
    ])
  })

  it("runs onPluginInit in the bundler's process with what this build wrote to the cache", () => {
    build("2b")
    expect(trace("2b").map((e) => e.api)).toEqual([
      "onPreInit",
      "onPluginInit",
      "sourceNodes",
      "createPages",
      // the bundler's process (it has no nodes: no sourceNodes, no createPages)
      "onPluginInit",
    ])
    // the main process's onPluginInit reads the previous build's token, the child's this build's
    const inits = trace("2b").filter((e) => e.api === "onPluginInit")
    expect(inits.map((e) => e.token)).toEqual(["2", "2b"])
  })

  it("deletes the plugin caches when no nodes were restored", async () => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    // a failed first build: sources items 1-3 and stores since = 3, then fails before its nodes are
    // persisted
    expect(() => build("3", { CACHE_PROBE_ITEMS: "1,2,3", CACHE_PROBE_FAIL: "1" })).toThrow()
    expect(entry("3", "createPages").items).toEqual([1, 2, 3])
    // (cache.ts wrote since = 3 into the run's file after 2 s, before the build failed: the plugin
    // waits for that)
    expect(await uncommittedValues(site, "cache-probe", "since")).toEqual([3])
    // nothing to restore: the source plugin must not resume from since = 3
    build("4", { CACHE_PROBE_ITEMS: "1,2,3" })
    expect(entry("4", "onPluginInit").token).toBeUndefined()
    expect(entry("4", "createPages").items).toEqual([1, 2, 3])
    // restored nodes keep the plugin caches
    build("5", { CACHE_PROBE_ITEMS: "1,2,3,4" })
    expect(entry("5", "onPluginInit").token).toBe("4")
    expect(entry("5", "createPages").items).toEqual([1, 2, 3, 4])
    // a missing cache key: nothing is restored either
    fs.rmSync(path.join(site, ".cache/goatly-cache.json"))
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
    // (the write-behind wrote since = 5 into the run's file before the build failed: the plugin
    // waits for that)
    expect(await uncommittedValues(site, "cache-probe", "since")).toEqual([5])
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
      // (BREAK_PLUGIN_CACHE: after the main thread opened the plugin cache's manifest, when it
      // persists the nodes for the query workers, the manifest is changed so that a new connection
      // cannot open it: of another version, and its migration fails on a view named like a table it
      // drops. The file stays in place: it is open, and on Windows a file another handle has open
      // without FILE_SHARE_DELETE can't be removed)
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
      const file = path.join(options.cacheDir, "caches-lsm", "meta.sqlite")
      if (!isMainThread || !process.env.BREAK_PLUGIN_CACHE || !fs.statSync(file).isFile()) return
      const { DatabaseSync } = await import("node:sqlite")
      const db = new DatabaseSync(file)
      try {
        db.exec("PRAGMA busy_timeout = 10000")
        db.exec("ALTER TABLE files RENAME TO files_old")
        db.exec("CREATE VIEW files AS SELECT * FROM files_old")
        db.exec("PRAGMA user_version = 999")
      } finally {
        db.close()
      }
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
    if (site) removeSite(site)
  })

  const build = (env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: { ...process.env, GOATLY_SILENT: "", CI: "1", ...env },
    })
    return { status, output: stdout + stderr }
  }
  /** the page queries run again (the nodes are restored: the plugin caches are kept) */
  const forgetQueries = () => {
    for (const dir of ["data/query-state", "html-state"])
      fs.rmSync(path.join(site, ".cache", dir), { recursive: true, force: true })
  }
  const queryWorkers = {
    GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
    GOATLY_RENDER_WORKERS: "2",
  }
  const authors = () =>
    [0, 1, 2, 3].map(
      (i) =>
        fs
          .readFileSync(path.join(site, `public/p/${i}/index.html`), "utf8")
          .match(/author: (\w+)/)?.[1],
    )

  it("runs the page queries in the main thread when its entries are kept in memory", () => {
    expect(build({ GOATLY_PARALLEL_QUERIES: "false" }).status).toBe(0)
    const file = path.join(site, ".cache/caches-lsm/meta.sqlite")
    fs.rmSync(path.dirname(file), { recursive: true, force: true })
    fs.mkdirSync(file, { recursive: true })
    forgetQueries()
    const { status, output } = build({ ...queryWorkers, GOATLY_VERBOSE: "1" })
    expect(status, output).toBe(0)
    expect(authors()).toEqual(["Grace", "Ada", "Grace", "Ada"])
    expect(output.match(/The plugin cache could not be opened/g)).toHaveLength(1)
    expect(output).toContain("plugin cache not shared between threads")
    expect(fs.statSync(file).isDirectory()).toBe(true)
  })

  it("fails the build when a query worker cannot open the plugin cache", () => {
    fs.rmSync(path.join(site, ".cache/caches-lsm"), { recursive: true, force: true })
    forgetQueries()
    const { status, output } = build({ ...queryWorkers, BREAK_PLUGIN_CACHE: "1" })
    expect(status, output).not.toBe(0)
    expect(output).toContain("query worker: could not open the plugin cache")
    expect(output).not.toContain("The plugin cache could not be opened")
  })
})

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
exports.onPostBuild = () => {
  if (process.env.CACHE_PROBE_FAIL) throw new Error("cache-probe: failing build")
}
`

describe("e2e: plugin cache writes of query workers", () => {
  let site: string
  beforeAll(() => {
    site = createSite({
      "gatsby-config.js": `module.exports = { plugins: ["cache-writer"] }\n`,
      "plugins/cache-writer/package.json": JSON.stringify({
        name: "cache-writer",
        version: "1.0.0",
      }),
      "plugins/cache-writer/gatsby-node.js": WRITER,
      "src/templates/page.js": `import { graphql } from "gatsby"
export default function Page({ data }) {
  return <p>{data.resolved}</p>
}
export const query = graphql\`query ($i: Int!) { resolved(i: $i) }\`
`,
    })
  })
  afterAll(() => {
    if (site) removeSite(site)
  })

  const build = (run: string, env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        GOATLY_SILENT: "",
        CI: "1",
        CACHE_PROBE_RUN: run,
        GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
        GOATLY_RENDER_WORKERS: "2",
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

  it("reverts what the query workers of a failed build wrote, keeps what was committed before", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    // the next build fails after its query workers wrote to the cache
    const failed = build("2", { CACHE_PROBE_FAIL: "1" })
    expect(failed.status, failed.output).not.toBe(0)
    const resolvers = trace("2").filter((entry) => entry.api === "resolver")
    expect(resolvers.map((entry) => entry.mainThread)).toEqual([false, false, false, false])

    const next = build("3")
    expect(next.status, next.output).toBe(0)
    // createPages wrote before the nodes for the workers were persisted: committed with them
    expect(trace("3").find((entry) => entry.api === "onPluginInit")).toEqual({
      run: "3",
      api: "onPluginInit",
      pages: "2",
      resolved: "1",
    })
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
    if (site) removeSite(site)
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
    expect(buildSite(site, "3", { GOATLY_SILENT: "" })).toContain(message)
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
    expect(buildSite(site, "5", { GOATLY_SILENT: "" })).toContain(message)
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
            GOATLY_SILENT: "1",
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
    if (site) removeSite(site)
  })

  /** output lines of a build (not silent); `strip`: the logfile store's methods to remove */
  const build = (strip = "") => {
    const result = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        GOATLY_SILENT: "",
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
    fs.rmSync(path.join(site, ".cache/goatly-cache.json"))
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
