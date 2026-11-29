import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { closeCaches, getCache, setCacheRoot } from "../src/node/cache"

describe("plugin cache (SQLite)", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-"))
    setCacheRoot(dir)
  })
  afterEach(() => {
    closeCaches()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("keeps values for the next run", async () => {
    await getCache("plugin-a").set("key", { html: "<p>a</p>", list: [1, 2] })
    await getCache("plugin-b").set("key", "b")
    closeCaches()
    setCacheRoot(dir)
    expect(await getCache("plugin-a").get("key")).toEqual({ html: "<p>a</p>", list: [1, 2] })
    expect(await getCache("plugin-b").get("key")).toBe("b")
  })

  it("stores large values without much overhead (rowid table)", async () => {
    const cache = getCache("plugin-a")
    const value = "x".repeat(6000)
    for (let i = 0; i < 2000; i++) await cache.set(`key-${i}`, `${i}:${value}`)
    closeCaches()
    // (a WITHOUT ROWID table needs about 1.45 times the size of 6 KB values)
    const size = fs.statSync(path.join(dir, "caches.sqlite")).size
    expect(size / (2000 * 6000)).toBeLessThan(1.25)
    setCacheRoot(dir)
    expect(await getCache("plugin-a").get("key-1999")).toBe(`1999:${value}`)
  })
})
