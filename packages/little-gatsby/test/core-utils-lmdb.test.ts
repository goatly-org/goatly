import { execFileSync, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import { openBuiltinSqlite, readCacheDamage, type SqliteDb } from "../src/node/cache"
import { getLmdb, releaseCoreUtilsMutexes } from "../src/node/compat/core-utils-lmdb"
import { mapInternalSpecifier } from "../src/node/compat/module-hooks"
import { reporter } from "../src/node/reporter"

// the connections the store opens (to read their settings)
const connections = vi.hoisted(() => [] as SqliteDb[])
vi.mock("../src/node/cache", async (importOriginal) => {
  const cache = await importOriginal<typeof import("../src/node/cache")>()
  return {
    ...cache,
    openBuiltinSqlite: (file: string) => {
      const db = cache.openBuiltinSqlite(file)
      if (db) connections.push(db)
      return db
    },
  }
})

const pkg = fileURLToPath(new URL("..", import.meta.url))
const blog = fileURLToPath(new URL("../../../examples/blog", import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-core-utils-lmdb-"))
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
const require = createRequire(
  fs.realpathSync(path.join(process.cwd(), "node_modules/gatsby-source-filesystem/package.json")),
)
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

  it("reads a damaged database as empty for the rest of the build, and records it for the next start", async () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const cacheDir = path.join(tmp, "damaged", ".cache")
    const dbPath = path.join(cacheDir, "data", "gatsby-core-utils")
    const write = getLmdb().open({ path: dbPath })
    for (let i = 0; i < 100; i++)
      await write
        .openDB({ name: "remote-file" })
        .put(`https://x/${i}.png`, { path: "x".repeat(2000) })
    await write.close()
    // its pages after the schema damaged
    const fd = fs.openSync(`${dbPath}.sqlite`, "r+")
    for (let page = 3; page <= fs.fstatSync(fd).size / 4096; page++)
      fs.writeSync(fd, crypto.randomBytes(4096), 0, 4096, (page - 1) * 4096)
    fs.closeSync(fd)
    const during = getLmdb().open({ path: dbPath })
    const files = during.openDB({ name: "remote-file" })
    expect(files.get("https://x/50.png")).toBeUndefined()
    expect(readCacheDamage(cacheDir)).toBe("database disk image is malformed")
    // (from then on in this thread's memory, as without SQLite: its mutexes still work)
    await files.put("https://x/new.png", { path: "new.png" })
    expect(files.get("https://x/new.png")).toEqual({ path: "new.png" })
    expect(files.get("https://x/1.png")).toBeUndefined()
    const mutex = during.openDB({ name: "mutex" })
    expect(await mutex.ifNoExists("lock", () => void mutex.put("lock", 0))).toBe(true)
    expect(await mutex.ifNoExists("lock", () => void mutex.put("lock", 0))).toBe(false)
    await during.close()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/^The cache is damaged and is deleted at the next start/)
    // a file that is not a database: found when it is opened, and by the next start (bootstrap
    // deletes the cache then)
    fs.writeFileSync(`${dbPath}.sqlite`, crypto.randomBytes(8192))
    const garbled = getLmdb().open({ path: dbPath })
    expect(garbled.openDB({ name: "remote-file" }).get("https://x/1.png")).toBeUndefined()
    await garbled.close()
    expect(readCacheDamage(cacheDir)).toBe("file is not a database")
    expect(releaseCoreUtilsMutexes(cacheDir)).toBe("file is not a database")
    // any other error is the caller's (e.g. "database is locked" when threads create the database
    // at the same time: a store of the thread's own would hide the other threads' mutexes)
    const other = path.join(tmp, "other-error", "gatsby-core-utils")
    fs.mkdirSync(path.dirname(other), { recursive: true })
    const db = openBuiltinSqlite(`${other}.sqlite`)!
    db.exec("CREATE TABLE kv (other TEXT)")
    db.close()
    expect(() => getLmdb().open({ path: other })).toThrow(/no such column/)
    warn.mockRestore()
  })

  // lmdb 2.5.3 (gatsby-core-utils' own) does not load on Bun
  const bunInstalled = spawnSync("bun", ["--version"]).status === 0
  for (const runtime of bunInstalled ? ["node", "bun"] : ["node"]) {
    it(`lets fetchRemoteFile download files and find them in a later build on ${runtime}`, () => {
      const script = path.join(tmp, "fetch-remote-file.mjs")
      fs.writeFileSync(script, FETCH_SCRIPT)
      const root = path.join(tmp, runtime)
      const run = (...args: string[]) =>
        JSON.parse(
          execFileSync(runtime === "node" ? process.execPath : "bun", [script, root, ...args], {
            cwd: blog,
            encoding: "utf8",
            // as in a site: without pnpm's NODE_PATH (node_modules/.pnpm/node_modules)
            env: { ...process.env, NODE_PATH: undefined },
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
      expect(child.signal, child.stderr).toBe("SIGKILL")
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
