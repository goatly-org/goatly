import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { markUnsynced, sameBoot, syncCache, UNSYNCED_MARKER } from "../src/node/cache-sync"

/**
 * `.cache`'s unsynced marker: written before a run writes to `.cache`, removed once what the run
 * changed is synced. One of another boot of the system means that `.cache` is deleted.
 */
describe("unsynced marker", () => {
  let dir: string
  /** the mtime and ctime that stat reports for files `write` gave an age (ctime can't be set) */
  let changed: Map<string, number>
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-sync-"))
    changed = new Map()
    const { statSync } = fs
    vi.spyOn(fs, "statSync").mockImplementation(((file: string) => {
      const time = changed.get(file)
      return time === undefined ? statSync(file) : { mtimeMs: time, ctimeMs: time }
    }) as typeof fs.statSync)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const marker = () => path.join(dir, UNSYNCED_MARKER)
  const readMarker = () => JSON.parse(fs.readFileSync(marker(), "utf8"))
  /** writes `file` (relative to the cache), changed `age` ms ago, as its directory */
  const write = (file: string, age = 0) => {
    const full = path.join(dir, file)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, file)
    for (const entry of [full, path.dirname(full)])
      if (age) changed.set(entry, Date.now() - age)
      else changed.delete(entry)
  }
  /** what `fn` fsyncs, relative to the cache ("" for the cache itself) */
  const synced = (fn: () => void) => {
    const { openSync, fsyncSync } = fs
    const files = new Map<number, string>()
    const result: (string | undefined)[] = []
    const spies = [
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const fd = openSync(...args)
        files.set(fd, path.relative(dir, String(args[0])))
        return fd
      }),
      vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        result.push(files.get(fd))
        fsyncSync(fd)
      }),
    ]
    fn()
    for (const spy of spies) spy.mockRestore()
    return result
  }

  it("is written before a run, and removed once what changed since is synced", () => {
    write("old/kept.bin", 60_000)
    const deleteCache = vi.fn()
    expect(synced(() => expect(markUnsynced(dir, deleteCache)).toBe(false))).toEqual([
      UNSYNCED_MARKER,
      "",
    ])
    expect(deleteCache).not.toHaveBeenCalled()
    expect(sameBoot(readMarker().boot)).toBe(true)
    expect(Math.abs(readMarker().time - Date.now())).toBeLessThan(5000)
    write("caches.sqlite")
    write("data/logfile/index")
    write("old/new.bin")
    const files = synced(() => syncCache(dir))
    expect(fs.existsSync(marker())).toBe(false)
    expect(files).toEqual(
      expect.arrayContaining(["caches.sqlite", "data/logfile/index", "data/logfile", "data"]),
    )
    // (old: its entries changed, kept.bin didn't. The cache last: its marker removed)
    expect(files).toContain("old/new.bin")
    expect(files).toContain("old")
    expect(files).not.toContain("old/kept.bin")
    expect(files.at(-1)).toBe("")
  })

  it("keeps the time of a marker of this boot: that run's writes are synced with this one's", () => {
    markUnsynced(dir, () => {})
    // (a build that failed or was killed a minute ago)
    const time = Date.now() - 60_000
    fs.writeFileSync(marker(), JSON.stringify({ ...readMarker(), time }))
    write("caches/plugin/download.bin", 30_000)
    write("caches/plugin/older.bin", 90_000)
    const deleteCache = vi.fn()
    expect(markUnsynced(dir, deleteCache)).toBe(false)
    expect(deleteCache).not.toHaveBeenCalled()
    expect(readMarker().time).toBe(time)
    const files = synced(() => syncCache(dir))
    expect(files).toContain("caches/plugin/download.bin")
    expect(files).not.toContain("caches/plugin/older.bin")
  })

  it("syncs a file the run wrote with an older mtime (e.g. extracted from an archive)", () => {
    markUnsynced(dir, () => {})
    write("caches/plugin/extracted.bin")
    const time = new Date(Date.now() - 3_600_000)
    fs.utimesSync(path.join(dir, "caches/plugin/extracted.bin"), time, time)
    expect(synced(() => syncCache(dir))).toContain("caches/plugin/extracted.bin")
  })

  it.each([
    ["of another boot", () => JSON.stringify({ boot: "another boot", time: Date.now() })],
    ["that can't be read (torn)", () => '{"boot":"f5d'],
  ])("has the cache deleted before a run when an earlier run left one %s", (_, marked) => {
    markUnsynced(dir, () => {})
    const content = marked()
    fs.writeFileSync(marker(), content)
    // (while that marker is still there: a start that ends before the deletion leaves it)
    const deleteCache = vi.fn(() => expect(fs.readFileSync(marker(), "utf8")).toBe(content))
    expect(markUnsynced(dir, deleteCache)).toBe(true)
    expect(deleteCache).toHaveBeenCalledTimes(1)
    expect(sameBoot(readMarker().boot)).toBe(true)
    expect(Math.abs(readMarker().time - Date.now())).toBeLessThan(5000)
  })

  it("keeps the marker when a file can't be synced", () => {
    markUnsynced(dir, () => {})
    write("caches.sqlite")
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" })
    })
    syncCache(dir)
    expect(sameBoot(readMarker().boot)).toBe(true)
  })

  it("removes the marker where directories can't be synced (e.g. VirtualBox's shares)", () => {
    markUnsynced(dir, () => {})
    write("caches.sqlite")
    const { fsyncSync } = fs
    vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory())
        throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" })
      fsyncSync(fd)
    })
    syncCache(dir)
    expect(fs.existsSync(marker())).toBe(false)
  })

  it("takes boot times at most 2 minutes apart for the same boot where there is no boot id", () => {
    const booted = Date.now() - 3_600_000
    expect(sameBoot(booted, booted + 90_000)).toBe(true)
    expect(sameBoot(booted, booted - 90_000)).toBe(true)
    expect(sameBoot(booted, booted + 3 * 60_000)).toBe(false)
    expect(sameBoot("f5d0c1e2", "f5d0c1e2")).toBe(true)
    expect(sameBoot(booted, "f5d0c1e2")).toBe(false)
    expect(sameBoot(undefined, "f5d0c1e2")).toBe(false)
  })
})
