import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"

// (a fresh module per test, like a new process)
let cache: typeof import("../src/node/cache")
let warn: MockInstance<(text: string) => void>

/**
 * The plugin cache's unsynced marker (caches.sqlite.unsynced): written when a run starts, removed
 * once what it wrote is on disk. One of another boot of the system means the database is deleted.
 */
describe("plugin cache: runs that did not sync", () => {
  let dir: string
  const newProcess = async () => {
    cache?.closeCaches()
    vi.resetModules()
    const { reporter } = await import("../src/node/reporter")
    warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    cache = await import("../src/node/cache")
    cache.setCacheRoot(dir)
  }
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-unsynced-"))
    await newProcess()
  })
  afterEach(() => {
    cache.closeCaches()
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const file = (suffix = "") => path.join(dir, `caches.sqlite${suffix}`)
  const readMarker = () => JSON.parse(fs.readFileSync(file(".unsynced"), "utf8"))
  const writeMarker = (marker: unknown) =>
    fs.writeFileSync(
      file(".unsynced"),
      typeof marker === "string" ? marker : JSON.stringify(marker),
    )

  it("is written when the run starts and removed once the run's writes are on disk", async () => {
    expect(fs.existsSync(file(".unsynced"))).toBe(false)
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    const marker = readMarker()
    expect(marker.pid).toBe(process.pid)
    expect(["string", "number"]).toContain(typeof marker.boot)
    const a = cache.getCache("plugin-a")
    await a.set("committed", 1)
    await cache.commitCacheRun()
    await a.set("buffered", 2)
    const syncNodes = vi.fn()
    expect(cache.finishCacheRun(syncNodes)).toBe(true)
    expect(syncNodes).toHaveBeenCalledTimes(1)
    // the database closed (its WAL written into it and deleted), the marker removed
    expect(fs.existsSync(file(".unsynced"))).toBe(false)
    expect(fs.existsSync(file("-wal"))).toBe(false)
    // (once per run)
    expect(cache.finishCacheRun(syncNodes)).toBe(false)
    expect(syncNodes).toHaveBeenCalledTimes(1)
    await newProcess()
    // (the buffered write was not committed: reverted)
    expect(cache.startCacheRun()).toEqual({ reverted: 1 })
    expect(await cache.getCache("plugin-a").get("committed")).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it("logs and marks the writes made after the run ended (the process goes on)", async () => {
    cache.startCacheRun()
    const a = cache.getCache("source-x")
    await a.set("token", "t1")
    // (the nodes persisted with t1)
    await cache.commitCacheRun()
    expect(cache.finishCacheRun()).toBe(true)
    expect(fs.existsSync(file(".unsynced"))).toBe(false)
    // e.g. a watcher after develop's close(): sourcing without a node persist
    expect(await a.get("token")).toBe("t1")
    expect(readMarker().pid).toBe(process.pid)
    await a.set("token", "t2")
    // (when the process exits)
    expect(cache.finishCacheRun()).toBe(true)
    expect(fs.existsSync(file(".unsynced"))).toBe(false)
    await newProcess()
    expect(cache.startCacheRun()).toEqual({ reverted: 1 })
    expect(await cache.getCache("source-x").get("token")).toBe("t1")
  })

  it("keeps the database after a run of this boot that did not finish (the process was killed)", async () => {
    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    await a.set("committed", 1)
    await cache.commitCacheRun()
    await a.set("uncommitted", 2)
    cache.persistCaches()
    // (killed: no finishCacheRun; another process id)
    writeMarker({ ...readMarker(), pid: 999_999_999 })
    await newProcess()
    expect(cache.startCacheRun()).toEqual({ reverted: 1 })
    const b = cache.getCache("plugin-a")
    expect(await b.get("committed")).toBe(1)
    expect(await b.get("uncommitted")).toBeUndefined()
    // (this run's marker now)
    expect(readMarker().pid).toBe(process.pid)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([
    ["of another boot", { boot: "another boot", pid: 4321 }, "process 4321"],
    ["that can't be read (torn)", '{"boot":"f5d', "an earlier run"],
  ])("deletes the database when the run starts after a marker %s", async (_, marker, run) => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", 1)
    await cache.commitCacheRun()
    cache.closeCaches()
    writeMarker(marker)
    await newProcess()
    // (what else that run wrote, while its marker is still there)
    const deleteUnsynced = vi.fn(() =>
      expect(fs.readFileSync(file(".unsynced"), "utf8")).toBe(
        typeof marker === "string" ? marker : JSON.stringify(marker),
      ),
    )
    // (reported by bootstrap, once gatsby-config's reporter is set up)
    expect(cache.startCacheRun(deleteUnsynced)).toEqual({ reverted: 0, unsynced: run })
    expect(deleteUnsynced).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
    expect(await cache.getCache("plugin-a").get("key")).toBeUndefined()
    expect(readMarker().pid).toBe(process.pid)
    await cache.getCache("plugin-a").set("key", 2)
    await cache.commitCacheRun()
    expect(cache.finishCacheRun()).toBe(true)
    await newProcess()
    expect(cache.startCacheRun(deleteUnsynced)).toEqual({ reverted: 0 })
    expect(deleteUnsynced).toHaveBeenCalledTimes(1)
    expect(await cache.getCache("plugin-a").get("key")).toBe(2)
  })

  it("keeps a marker of another boot until what that run wrote is deleted, also with a damage marker", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", 1)
    await cache.commitCacheRun()
    cache.closeCaches()
    writeMarker({ boot: "another boot", pid: 4321 })
    fs.writeFileSync(file(".damaged"), "found by a query worker")
    await newProcess()
    // (e.g. the node store's files can't be deleted: the next start tries again)
    expect(() =>
      cache.startCacheRun(() => {
        throw new Error("EBUSY")
      }),
    ).toThrow("EBUSY")
    expect(readMarker()).toEqual({ boot: "another boot", pid: 4321 })
    await newProcess()
    const deleteUnsynced = vi.fn()
    // (reported as the unclean shutdown: bootstrap deletes the nodes for it, not for the damage)
    expect(cache.startCacheRun(deleteUnsynced)).toEqual({ reverted: 0, unsynced: "process 4321" })
    expect(deleteUnsynced).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(file(".damaged"))).toBe(false)
    expect(readMarker().pid).toBe(process.pid)
    expect(await cache.getCache("plugin-a").get("key")).toBeUndefined()
  })

  it("is written whole or not at all (a full disk)", async () => {
    const write = fs.writeFileSync as (...args: unknown[]) => void
    vi.spyOn(fs, "writeFileSync").mockImplementation(((target: string, data: string, ...rest) => {
      if (!String(target).includes(".unsynced")) return write(target, data, ...rest)
      // (half of it written)
      write(target, data.slice(0, 5))
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    }) as typeof fs.writeFileSync)
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", 1)
    await cache.commitCacheRun()
    vi.mocked(fs.writeFileSync).mockRestore()
    // (the run went on without a marker)
    expect(fs.existsSync(file(".unsynced"))).toBe(false)
    expect(cache.finishCacheRun()).toBe(false)
    await newProcess()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    expect(await cache.getCache("plugin-a").get("key")).toBe(1)
  })

  it("compares the boot time with a tolerance where there is no boot id (macOS, Windows)", async () => {
    const readFileSync = fs.readFileSync
    vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest) => {
      if (file === "/proc/sys/kernel/random/boot_id") throw new Error("ENOENT")
      return (readFileSync as any)(file, ...rest)
    }) as typeof fs.readFileSync)
    vi.spyOn(os, "uptime").mockReturnValue(3600)
    const booted = Date.now() - 3600 * 1000
    cache.startCacheRun()
    expect(Math.abs(readMarker().boot - booted)).toBeLessThan(5000)
    await cache.getCache("plugin-a").set("key", 1)
    await cache.commitCacheRun()
    cache.closeCaches()
    // the clock moved by a minute: the same boot
    writeMarker({ boot: booted + 60_000, pid: 1 })
    await newProcess()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    expect(await cache.getCache("plugin-a").get("key")).toBe(1)
    cache.closeCaches()
    // booted 5 minutes later: another boot
    writeMarker({ boot: booted + 5 * 60_000, pid: 1 })
    await newProcess()
    expect(cache.startCacheRun()).toEqual({ reverted: 0, unsynced: "process 1" })
    expect(await cache.getCache("plugin-a").get("key")).toBeUndefined()
  })

  it("stays while another connection has the database open, or the nodes could not be synced", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", 1)
    await cache.commitCacheRun()
    // (e.g. a query worker that is still running)
    const other = cache.openBuiltinSqlite(file())!
    other.prepare("SELECT count(*) AS n FROM cache").get()
    const syncNodes = vi.fn()
    expect(cache.finishCacheRun(syncNodes)).toBe(false)
    expect(syncNodes).not.toHaveBeenCalled()
    expect(readMarker().pid).toBe(process.pid)
    other.close()

    await newProcess()
    cache.startCacheRun()
    expect(await cache.getCache("plugin-a").get("key")).toBe(1)
    expect(
      cache.finishCacheRun(() => {
        throw new Error("EIO")
      }),
    ).toBe(false)
    expect(readMarker().pid).toBe(process.pid)
  })

  it("is removed at the end of a run whose database can't be opened (a directory in its place)", async () => {
    fs.mkdirSync(file())
    cache.startCacheRun()
    expect(readMarker().pid).toBe(process.pid)
    const syncNodes = vi.fn()
    expect(cache.finishCacheRun(syncNodes)).toBe(true)
    expect(syncNodes).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(file(".unsynced"))).toBe(false)
  })

  it("is left to the process that wrote it last", async () => {
    cache.startCacheRun()
    // (another process started a run meanwhile: it removes the marker when it finishes)
    writeMarker({ ...readMarker(), pid: 999_999_999 })
    expect(cache.finishCacheRun()).toBe(true)
    expect(readMarker().pid).toBe(999_999_999)
  })
})
