import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import type { SqliteDb } from "../src/node/utils/builtin-sqlite"
import { getLmdb, releaseCoreUtilsMutexes } from "../src/node/compat/core-utils-lmdb"
import { mapInternalSpecifier } from "../src/node/compat/module-hooks"
import { blogCoreUtilsDir, executable, makeNoLmdbSite, runtimes, siteEnv } from "./no-lmdb-fixture"

// the connections the store opens (to read their settings)
const connections = vi.hoisted(() => [] as SqliteDb[])
vi.mock("../src/node/utils/builtin-sqlite", async (importOriginal) => {
  const sqlite = await importOriginal<typeof import("../src/node/utils/builtin-sqlite")>()
  return {
    ...sqlite,
    openBuiltinSqlite: (file: string) => {
      const db = sqlite.openBuiltinSqlite(file)
      if (db) connections.push(db)
      return db
    },
  }
})

const pkg = fileURLToPath(new URL("..", import.meta.url))
const blog = fileURLToPath(new URL("../../../examples/blog", import.meta.url))
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-core-utils-lmdb-")))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/**
 * What gatsby-source-filesystem's createRemoteFileNode does in a site's process (the built
 * package – run `pnpm build` first). `<root> [url]`: without url, it downloads from a server of
 * its own; with the url of an earlier run (whose server is gone), the file must be found through
 * gatsby-core-utils' database.
 */
const FETCH_SCRIPT = `import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createRequire } from "node:module"
const [root, cachedUrl] = process.argv.slice(2)
const { registerGatsbyModuleHooks } = await import(${JSON.stringify(
  pathToFileURL(path.join(pkg, "dist/node/compat/module-hooks.js")).href,
)})
registerGatsbyModuleHooks({ build: true })
globalThis.__GATSBY = { root }
// (examples/blog: through gatsby-source-filesystem; a fixture site has gatsby-core-utils itself)
const from = ["gatsby-source-filesystem", "gatsby-core-utils"]
  .map((name) => path.join(process.cwd(), "node_modules", name, "package.json"))
  .find((file) => fs.existsSync(file))
const require = createRequire(fs.realpathSync(from))
let url = cachedUrl
let server
if (!url) {
  server = http.createServer((req, res) => res.end("remote file"))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  url = "http://127.0.0.1:" + server.address().port + "/file.txt"
}
try {
  const { fetchRemoteFile } = require("gatsby-core-utils")
  const file = await fetchRemoteFile({ url, directory: path.join(root, "files"), cacheKey: "1" })
  const lmdb = Object.keys(require.cache).filter((id) =>
    id.replaceAll("\\\\", "/").includes("/node_modules/lmdb/"),
  )
  console.log(JSON.stringify({ url, file, text: fs.readFileSync(file, "utf8"), lmdb }))
} finally {
  server?.close()
}
`

/** `<path>`: writes to the database at `path` (the built package), then gets killed */
const KILLED_SCRIPT = `import { getLmdb } from ${JSON.stringify(
  pathToFileURL(path.join(pkg, "dist/node/compat/core-utils-lmdb.js")).href,
)}
const root = getLmdb().open({ path: process.argv[2] })
const files = root.openDB({ name: "remote-file" })
const mutex = root.openDB({ name: "mutex" })
for (let i = 0; i < 100; i++) await files.put("https://x/" + i + ".png", { path: i + ".png" })
await mutex.ifNoExists("lock", () => void mutex.put("lock", 0))
await files.remove("https://x/0.png")
process.kill(process.pid, "SIGKILL")
`

describe("gatsby-core-utils' get-lmdb", () => {
  it("is replaced for gatsby-core-utils only", () => {
    const shim = path.join(pkg, "dist", "node", "compat", "core-utils-lmdb.js")
    for (const parent of [
      "/site/node_modules/gatsby-core-utils/dist/utils/get-storage.js",
      "C:\\site\\node_modules\\gatsby-core-utils\\dist\\utils\\get-storage.js",
      "file:///site/node_modules/.pnpm/gatsby-core-utils@4.16.0/node_modules/gatsby-core-utils/dist/utils/get-storage.mjs",
    ]) {
      expect(mapInternalSpecifier("./get-lmdb", parent), parent).toBe(shim)
      expect(mapInternalSpecifier("./get-lmdb.js", parent), parent).toBe(shim)
    }
    expect(mapInternalSpecifier("./get-lmdb", "/site/node_modules/other/utils/x.js")).toBe(
      undefined,
    )
    expect(mapInternalSpecifier("lmdb", "/site/node_modules/gatsby-core-utils/dist/x.js")).toBe(
      undefined,
    )
  })

  it("is not replaced with GOATLY_CORE_UTILS_STORAGE=lmdb, md5-file still is", () => {
    const parent = "/site/node_modules/gatsby-core-utils/dist/utils/get-storage.js"
    expect(mapInternalSpecifier("./get-lmdb", parent, "lmdb")).toBe(undefined)
    expect(mapInternalSpecifier("./get-lmdb", parent, "sqlite")).toBe(
      path.join(pkg, "dist", "node", "compat", "core-utils-lmdb.js"),
    )
    expect(
      mapInternalSpecifier(
        "./md5-file",
        "/site/node_modules/gatsby-core-utils/dist/index.js",
        "lmdb",
      ),
    ).toBe(path.join(pkg, "dist", "compat", "md5-file.js"))
  })

  it("matches the installed gatsby-core-utils' layout", () => {
    // (what the hooks, the SSR plugin and the Bun plugin rely on)
    const dist = path.join(blogCoreUtilsDir(), "dist", "utils")
    const getStorage = fs.readFileSync(path.join(dist, "get-storage.js"), "utf8")
    expect(getStorage).toContain('require("./get-lmdb")')
    expect(getStorage).toContain("(0, _getLmdb.getLmdb)()")
    expect(fs.readFileSync(path.join(dist, "get-lmdb.js"), "utf8")).toContain(
      "exports.getLmdb = getLmdb",
    )
    expect(fs.existsSync(path.join(dist, "get-lmdb.mjs"))).toBe(true)
  })

  it("says which of lmdb's methods it does not have", async () => {
    const root = getLmdb().open({ path: path.join(tmp, "unsupported", "gatsby-core-utils") }) as any
    const db = root.openDB({ name: "mutex" })
    for (const [name, call] of [
      ["getRange", () => db.getRange({ start: "a" })],
      ["get", () => root.get("a")],
      ["transaction", () => root.transaction(() => {})],
    ] as const) {
      let error: any
      try {
        call()
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(TypeError)
      expect(error.code).toBe("GOATLY_CORE_UTILS_UNSUPPORTED")
      expect(error.message).toBe(
        `${name}() is not supported by goatly's SQLite store for gatsby-core-utils, which has the part of lmdb that gatsby-core-utils uses (open, openDB, get, put, remove, ifNoExists, clearAsync, close). To use the lmdb package instead, set GOATLY_CORE_UTILS_STORAGE=lmdb (Node.js; lmdb must be installed), and please report what called it at https://github.com/goatly-org/goatly/issues`,
      )
    }
    // (plain objects, not thenables)
    expect("then" in root).toBe(false)
    expect(await db.put("a", 1)).toBe(true)
    expect(db.get("a")).toBe(1)
    await root.close()
  })

  it("provides the lmdb API gatsby-core-utils uses, shared by every connection to the database", async () => {
    const { open } = getLmdb()
    const dbPath = path.join(tmp, "api", ".cache", "data", "gatsby-core-utils")
    const a = open({ path: dbPath })
    const b = open({ path: dbPath })
    const files = a.openDB({ name: "remote-file" })
    const mutexA = a.openDB({ name: "mutex" })
    const mutexB = b.openDB({ name: "mutex" })
    const info = { directory: "/d", path: "f.png", cacheKey: "k", headers: { etag: '"1"' } }
    expect(await files.put("https://x/f.png", info)).toBe(true)
    expect(b.openDB({ name: "remote-file" }).get("https://x/f.png")).toEqual(info)
    expect(mutexB.get("https://x/f.png")).toBeUndefined()
    // a conditional write: the first connection takes the lock, the second does not
    expect(await mutexA.ifNoExists("lock", () => void mutexA.put("lock", 0))).toBe(true)
    expect(await mutexB.ifNoExists("lock", () => void mutexB.put("lock", 0))).toBe(false)
    expect(await mutexA.remove("lock")).toBe(true)
    expect(await mutexA.remove("lock")).toBe(false)
    expect(await mutexB.ifNoExists("lock", () => void mutexB.put("lock", 0))).toBe(true)
    await mutexA.clearAsync()
    expect(mutexB.get("lock")).toBeUndefined()
    expect(files.get("https://x/f.png")).toEqual(info)
    await a.close()
    await b.close()
    expect(fs.existsSync(`${dbPath}.sqlite`)).toBe(true)
  })

  it("does not fsync on every commit", async () => {
    const root = getLmdb().open({
      path: path.join(tmp, "sync", ".cache", "data", "gatsby-core-utils"),
    })
    const db = connections.at(-1)!
    // (1: NORMAL; FULL, the default, fsyncs the WAL on every put and remove: about 3 per remote file)
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 })
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
    await root.close()
  })

  it("releases the mutexes an interrupted build left behind, and keeps the downloaded files", async () => {
    const cacheDir = path.join(tmp, "mutex", ".cache")
    releaseCoreUtilsMutexes(cacheDir) // (no database yet)
    const dbPath = path.join(cacheDir, "data", "gatsby-core-utils")
    const before = getLmdb().open({ path: dbPath })
    await before.openDB({ name: "mutex" }).put("-gatsby-core-utils:fetch:https://x/f.png", 0)
    await before.openDB({ name: "remote-file" }).put("https://x/f.png", { path: "f.png" })
    await before.close() // (killed: the mutex was never released)
    releaseCoreUtilsMutexes(cacheDir)
    const after = getLmdb().open({ path: dbPath })
    expect(after.openDB({ name: "mutex" }).get("-gatsby-core-utils:fetch:https://x/f.png")).toBe(
      undefined,
    )
    expect(after.openDB({ name: "remote-file" }).get("https://x/f.png")).toEqual({ path: "f.png" })
    await after.close()
  })

  // lmdb 2.5.3 (gatsby-core-utils' own) does not load on Bun
  for (const runtime of runtimes) {
    it(`lets fetchRemoteFile download files and find them in a later build on ${runtime}`, () => {
      const script = path.join(tmp, "fetch-remote-file.mjs")
      fs.writeFileSync(script, FETCH_SCRIPT)
      const root = path.join(tmp, runtime)
      const run = (...args: string[]) =>
        JSON.parse(
          execFileSync(runtime === "node" ? process.execPath : "bun", [script, root, ...args], {
            cwd: blog,
            encoding: "utf8",
            env: siteEnv(),
          }),
        )
      const first = run()
      expect(first.text).toBe("remote file")
      expect(first.lmdb).toEqual([])
      expect(fs.existsSync(path.join(root, ".cache", "data", "gatsby-core-utils.sqlite"))).toBe(
        true,
      )
      // a new process: the server is gone, the database knows the file
      const second = run(first.url)
      expect(second.file).toBe(first.file)
      expect(second.text).toBe("remote file")
    })

    it(`keeps every commit of a killed process on ${runtime}`, () => {
      const script = path.join(tmp, "killed.mjs")
      fs.writeFileSync(script, KILLED_SCRIPT)
      const dbPath = path.join(tmp, `killed-${runtime}`, ".cache", "data", "gatsby-core-utils")
      const child = spawnSync(runtime === "node" ? process.execPath : "bun", [script, dbPath], {
        encoding: "utf8",
      })
      // (Windows has no signals: process.kill(pid, "SIGKILL") terminates the process, Node's with
      // status 1)
      if (process.platform === "win32") expect(child.status ?? 0, child.stderr).not.toBe(0)
      else expect(child.signal, child.stderr).toBe("SIGKILL")
      const root = getLmdb().open({ path: dbPath })
      const files = root.openDB({ name: "remote-file" })
      expect(files.get("https://x/0.png")).toBeUndefined()
      for (let i = 1; i < 100; i++)
        expect(files.get(`https://x/${i}.png`)).toEqual({ path: `${i}.png` })
      expect(root.openDB({ name: "mutex" }).get("lock")).toBe(0)
      return root.close()
    })
  }
})

const distUrl = (file: string) => JSON.stringify(pathToFileURL(path.join(pkg, "dist", file)).href)

/**
 * `<url>`, in a site with @goatly/no-lmdb: the main thread (with goatly's hooks) holds a mutex
 * that a worker thread (without them: gatsby-core-utils' own `require("lmdb")` gets the stub)
 * waits for, then the worker downloads a file
 */
const WORKER_SCRIPT = `import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createRequire } from "node:module"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
const require = createRequire(path.join(process.cwd(), "node_modules/gatsby-core-utils/package.json"))
const loaded = (part) => Object.keys(require.cache).some((id) => id.replaceAll("\\\\", "/").includes(part))
if (isMainThread) {
  const { registerGatsbyModuleHooks } = await import(${distUrl("node/compat/module-hooks.js")})
  registerGatsbyModuleHooks({ build: true })
  const { createMutex } = require("gatsby-core-utils/mutex")
  const server = http.createServer((req, res) => res.end("remote file"))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const mutex = createMutex("k", 50)
  await mutex.acquire()
  const worker = new Worker(new URL(import.meta.url), {
    workerData: "http://127.0.0.1:" + server.address().port + "/file.txt",
  })
  const message = (waiting) => new Promise((resolve, reject) => {
    worker.on("message", (m) => (m === "waiting") === waiting && resolve(m))
    worker.on("error", reject)
  })
  const done = message(false)
  // (released 300 ms after the worker started waiting for it)
  await message(true)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const releasedAt = Date.now()
  await mutex.release()
  const result = await done
  server.close()
  await worker.terminate()
  console.log(JSON.stringify({ ...result, releasedAt, mainStub: loaded("goatly-no-lmdb/") }))
} else {
  const { createMutex } = require("gatsby-core-utils/mutex")
  const mutex = createMutex("k", 50)
  parentPort.postMessage("waiting")
  await mutex.acquire()
  const acquiredAt = Date.now()
  await mutex.release()
  const { fetchRemoteFile } = require("gatsby-core-utils")
  const file = await fetchRemoteFile({ url: workerData, directory: path.resolve("files"), cacheKey: "1" })
  parentPort.postMessage({ acquiredAt, text: fs.readFileSync(file, "utf8"), workerStub: loaded("goatly-no-lmdb/") })
}
`

/** Bun: an ESM import of gatsby-core-utils (Bun.plugin maps its get-lmdb.mjs) */
const ESM_SCRIPT = `import path from "node:path"
const { registerGatsbyModuleHooks } = await import(${distUrl("node/compat/module-hooks.js")})
registerGatsbyModuleHooks({ build: true })
const { createMutex } = await import(path.join(process.cwd(), "node_modules/gatsby-core-utils/dist/mutex.mjs"))
const mutex = createMutex("k", 50)
await mutex.acquire()
await mutex.release()
console.log(JSON.stringify({ ok: true }))
`

/** goatly's check of the site's lmdb (`GOATLY_CORE_UTILS_STORAGE=lmdb`, `<cacheDir>`) */
const PREPARE_SCRIPT = `const { registerGatsbyModuleHooks, getCoreUtilsStorage } = await import(${distUrl("node/compat/module-hooks.js")})
const { prepareCoreUtilsStorage } = await import(${distUrl("node/compat/core-utils-prepare.js")})
registerGatsbyModuleHooks({ build: true })
const messages = []
try {
  await prepareCoreUtilsStorage({
    siteDir: process.cwd(),
    cacheDir: process.argv[2],
    mode: getCoreUtilsStorage(),
    warn: (m) => messages.push(m),
    info: (m) => messages.push(m),
  })
  console.log(JSON.stringify({ messages }))
} catch (e) {
  console.log(JSON.stringify({ error: e.message, messages }))
}
`

const CHANGED_SCRIPT = `const { registerGatsbyModuleHooks } = await import(${distUrl("node/compat/module-hooks.js")})
registerGatsbyModuleHooks()
registerGatsbyModuleHooks({ build: true })
process.env.GOATLY_CORE_UTILS_STORAGE = "lmdb"
try {
  registerGatsbyModuleHooks()
  console.log(JSON.stringify({}))
} catch (e) {
  console.log(JSON.stringify({ error: e.message }))
}
`

/** lmdb mode, in examples/blog with `__GATSBY.root = <root>`: acquires a mutex, then gets killed */
const LOCK_SCRIPT = `import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
const { registerGatsbyModuleHooks } = await import(${distUrl("node/compat/module-hooks.js")})
registerGatsbyModuleHooks({ build: true })
globalThis.__GATSBY = { root: process.argv[2] }
const require = createRequire(
  fs.realpathSync(path.join(process.cwd(), "node_modules/gatsby-source-filesystem/package.json")),
)
await require("gatsby-core-utils/mutex").createMutex("k").acquire()
process.kill(process.pid, "SIGKILL")
`

/** lmdb mode, the next build: goatly clears the mutexes, then the mutex can be acquired */
const LMDB_MODE_SCRIPT = `import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
const { registerGatsbyModuleHooks, getCoreUtilsStorage } = await import(${distUrl("node/compat/module-hooks.js")})
const { prepareCoreUtilsStorage } = await import(${distUrl("node/compat/core-utils-prepare.js")})
registerGatsbyModuleHooks({ build: true })
const root = process.argv[2]
globalThis.__GATSBY = { root }
const messages = []
await prepareCoreUtilsStorage({
  siteDir: process.cwd(),
  cacheDir: path.join(root, ".cache"),
  mode: getCoreUtilsStorage(),
  warn: (m) => messages.push(m),
  info: (m) => messages.push(m),
})
const require = createRequire(
  fs.realpathSync(path.join(process.cwd(), "node_modules/gatsby-source-filesystem/package.json")),
)
const timer = setTimeout(() => {
  console.log(JSON.stringify({ acquired: false, messages }))
  process.exit(0)
}, 10_000)
await require("gatsby-core-utils/mutex").createMutex("k", 100).acquire()
clearTimeout(timer)
const lmdb = Object.keys(require.cache).filter((id) => id.replaceAll("\\\\", "/").includes("/node_modules/lmdb/"))
console.log(JSON.stringify({ acquired: true, lmdb, messages }))
process.exit(0)
`

describe("gatsby-core-utils without lmdb, and with GOATLY_CORE_UTILS_STORAGE=lmdb", () => {
  const scripts = path.join(tmp, "scripts")
  fs.mkdirSync(scripts, { recursive: true })
  const script = (name: string, code: string) => {
    const file = path.join(scripts, name)
    fs.writeFileSync(file, code)
    return file
  }
  const sites = new Map<string, string>()
  /** a site whose gatsby-core-utils gets @goatly/no-lmdb (`link-stub`) or no lmdb (`absent`) */
  const site = (lmdb: "link-stub" | "absent") => {
    let dir = sites.get(lmdb)
    if (!dir) sites.set(lmdb, (dir = makeNoLmdbSite(path.join(tmp, `site-${lmdb}`), { lmdb })))
    return dir
  }
  const run = (
    runtime: "node" | "bun",
    file: string,
    args: string[],
    cwd: string,
    env: Record<string, string | undefined> = {},
  ) => {
    const child = spawnSync(executable(runtime), [file, ...args], {
      cwd,
      encoding: "utf8",
      env: siteEnv(env),
    })
    expect(child.status, child.stderr).toBe(0)
    return JSON.parse(child.stdout.trim().split("\n").at(-1)!)
  }
  const E_STUB = `gets @goatly/no-lmdb from the site's "lmdb" override`

  for (const runtime of runtimes) {
    it(`fetchRemoteFile without lmdb on ${runtime}`, () => {
      const root = path.join(tmp, `absent-${runtime}`)
      const result = run(runtime, script("fetch.mjs", FETCH_SCRIPT), [root], site("absent"))
      expect(result.text).toBe("remote file")
      expect(result.lmdb).toEqual([])
      expect(fs.existsSync(path.join(root, ".cache", "data", "gatsby-core-utils.sqlite"))).toBe(
        true,
      )
    })

    it(`worker thread without the hooks shares the store on ${runtime}`, () => {
      const dir = site("link-stub")
      fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
      const result = run(runtime, script("worker.mjs", WORKER_SCRIPT), [], dir)
      expect(result.text).toBe("remote file")
      // (the worker waited for the main thread's mutex: the same database)
      expect(result.acquiredAt).toBeGreaterThanOrEqual(result.releasedAt)
      expect(result.mainStub).toBe(false)
      expect(result.workerStub).toBe(true)
      expect(fs.existsSync(path.join(dir, ".cache", "data", "gatsby-core-utils.sqlite"))).toBe(true)
    })

    it(`lmdb mode with @goatly/no-lmdb on ${runtime}`, () => {
      const env = { GOATLY_CORE_UTILS_STORAGE: "lmdb" }
      const prepare = script("prepare.mjs", PREPARE_SCRIPT)
      const stubbed = run(
        runtime,
        prepare,
        [path.join(tmp, "p1", ".cache")],
        site("link-stub"),
        env,
      )
      expect(stubbed.error).toContain(
        `  gatsby-core-utils 4.16.0 (node_modules/gatsby-core-utils) ${E_STUB}`,
      )
      expect(stubbed.error).toContain("rm -rf node_modules package-lock.json")
      const absent = run(runtime, prepare, [path.join(tmp, "p2", ".cache")], site("absent"), env)
      expect(absent.error).toContain(
        `  gatsby-core-utils 4.16.0 (node_modules/gatsby-core-utils) finds no lmdb (it is not installed`,
      )
    })

    it(`lmdb mode without a gatsby-core-utils to check, or with one without lmdb, on ${runtime}`, () => {
      const env = { GOATLY_CORE_UTILS_STORAGE: "lmdb" }
      const prepare = script("prepare.mjs", PREPARE_SCRIPT)
      // no gatsby-core-utils: nothing to check, a warning
      const none = path.join(tmp, `none-${runtime}`)
      fs.mkdirSync(path.join(none, "node_modules"), { recursive: true })
      expect(run(runtime, prepare, [path.join(none, ".cache")], none, env)).toEqual({
        messages: [
          `GOATLY_CORE_UTILS_STORAGE=lmdb: no gatsby-core-utils 3.8 or later was found in the node_modules of ${none} or above, so goatly cannot check its lmdb or clear the mutexes an interrupted build left in .cache/data/gatsby-core-utils. If a build waits forever for a remote file, delete that directory.`,
        ],
      })
      // a gatsby-core-utils with get-lmdb that does not depend on lmdb (as 2.15 does)
      const old = path.join(tmp, `core-utils-2-${runtime}`)
      const copy = path.join(old, "node_modules", "gatsby-core-utils")
      fs.mkdirSync(path.join(copy, "dist", "utils"), { recursive: true })
      fs.writeFileSync(
        path.join(copy, "package.json"),
        JSON.stringify({ name: "gatsby-core-utils", version: "2.15.0" }),
      )
      fs.writeFileSync(
        path.join(copy, "dist", "utils", "get-lmdb.js"),
        `exports.getLmdb = () => require("lmdb")\n`,
      )
      expect(run(runtime, prepare, [path.join(old, ".cache")], old, env).error).toContain(
        `  gatsby-core-utils 2.15.0 (node_modules/gatsby-core-utils) finds no lmdb (this version does not depend on lmdb: add lmdb to the site's dependencies)`,
      )
    })
  }

  it.runIf(runtimes.includes("bun"))("ESM import of gatsby-core-utils on bun", () => {
    expect(run("bun", script("esm.mjs", ESM_SCRIPT), [], site("absent"))).toEqual({ ok: true })
  })

  it.runIf(runtimes.includes("bun"))("lmdb mode on bun", () => {
    const result = run("bun", script("prepare.mjs", PREPARE_SCRIPT), [path.join(tmp, "p3")], blog, {
      GOATLY_CORE_UTILS_STORAGE: "lmdb",
    })
    expect(result.error).toContain('could not load lmdb: Symbol "getByBinary" is missing')
    expect(result.error).toContain(
      "The lmdb 2.5.3 that gatsby-core-utils pins does not load on Bun: run goatly with Node.js.",
    )
  })

  /** `goatly build` in `dir`, whose gatsby-config writes a marker file */
  const build = (dir: string, env: Record<string, string>) => {
    fs.writeFileSync(
      path.join(dir, "gatsby-config.js"),
      `require("node:fs").writeFileSync(__dirname + "/marker", "")\nmodule.exports = {}\n`,
    )
    fs.rmSync(path.join(dir, "marker"), { force: true })
    return spawnSync(process.execPath, [path.join(pkg, "bin", "goatly.js"), "build"], {
      cwd: dir,
      encoding: "utf8",
      env: siteEnv({ GOATLY_SILENT: undefined, ...env }),
    })
  }

  it("an invalid GOATLY_CORE_UTILS_STORAGE stops before plugins on node", () => {
    const dir = path.join(tmp, "invalid")
    fs.mkdirSync(dir, { recursive: true })
    const child = build(dir, { GOATLY_CORE_UTILS_STORAGE: "true" })
    expect(child.status).not.toBe(0)
    expect(child.stderr).toContain(
      `GOATLY_CORE_UTILS_STORAGE is "true": use "sqlite" (goatly's SQLite store, the default) or "lmdb"`,
    )
    expect(fs.existsSync(path.join(dir, "marker"))).toBe(false)
  })

  it("lmdb mode with @goatly/no-lmdb stops before plugins on node", () => {
    const dir = site("link-stub")
    const child = build(dir, { GOATLY_CORE_UTILS_STORAGE: "lmdb" })
    expect(child.status).not.toBe(0)
    expect(child.stderr).toContain(E_STUB)
    expect(fs.existsSync(path.join(dir, "marker"))).toBe(false)
  })

  it("refuses another GOATLY_CORE_UTILS_STORAGE later in the same process on node", () => {
    expect(run("node", script("changed.mjs", CHANGED_SCRIPT), [], tmp)).toEqual({
      error: `GOATLY_CORE_UTILS_STORAGE changed from "sqlite" to "lmdb" in this process, after goatly's module hooks were set up for "sqlite": run a build with another value in a new process.`,
    })
  })

  // (lmdb 2.5.3's native binding: not on every platform and Node.js version)
  const lmdbLoads =
    spawnSync(
      process.execPath,
      [
        "-e",
        `require("node:module").createRequire(${JSON.stringify(path.join(blogCoreUtilsDir(), "package.json"))})("lmdb")`,
      ],
      { env: siteEnv() },
    ).status === 0
  if (!lmdbLoads) console.log("lmdb 2.5.3 does not load here: the lmdb mode tests are skipped")

  it.runIf(lmdbLoads)("lmdb mode releases a killed run's mutex on node", () => {
    const root = path.join(tmp, "lmdb-mode")
    const env = { GOATLY_CORE_UTILS_STORAGE: "lmdb" }
    const child = spawnSync(process.execPath, [script("lock.mjs", LOCK_SCRIPT), root], {
      cwd: blog,
      encoding: "utf8",
      env: siteEnv(env),
    })
    // (Windows has no signals: process.kill(pid, "SIGKILL") terminates the process, Node's with
    // status 1)
    if (process.platform === "win32") expect(child.status ?? 0, child.stderr).not.toBe(0)
    else expect(child.signal, child.stderr).toBe("SIGKILL")
    const result = run("node", script("lmdb-mode.mjs", LMDB_MODE_SCRIPT), [root], blog, env)
    expect(result.acquired).toBe(true)
    expect(result.lmdb.length).toBeGreaterThan(0)
    expect(result.messages).toEqual([
      "gatsby-core-utils keeps its data in lmdb (.cache/data/gatsby-core-utils): GOATLY_CORE_UTILS_STORAGE=lmdb",
    ])
    expect(fs.existsSync(path.join(root, ".cache", "data", "gatsby-core-utils", "data.mdb"))).toBe(
      true,
    )
    expect(fs.existsSync(path.join(root, ".cache", "data", "gatsby-core-utils.sqlite"))).toBe(false)
  })

  it.runIf(lmdbLoads)("lmdb mode stops for a damaged LMDB database on node", () => {
    const cacheDir = path.join(tmp, "damaged", ".cache")
    const dbDir = path.join(cacheDir, "data", "gatsby-core-utils")
    fs.mkdirSync(dbDir, { recursive: true })
    fs.writeFileSync(path.join(dbDir, "data.mdb"), "not an LMDB file\n")
    const result = run("node", script("prepare.mjs", PREPARE_SCRIPT), [cacheDir], blog, {
      GOATLY_CORE_UTILS_STORAGE: "lmdb",
    })
    expect(result.error).toMatch(
      /^GOATLY_CORE_UTILS_STORAGE=lmdb: could not clear the mutexes in \.cache\/data\/gatsby-core-utils \(.+\)\. Delete that directory \(remote files are then downloaded again\) and build again\.$/,
    )
  })
})
