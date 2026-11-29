import { randomBytes } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { closeCaches, getCache, persistCaches, setCacheRoot } from "../src/node/cache"

const require = createRequire(import.meta.url)

describe("plugin cache writes", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-flush-"))
    setCacheRoot(dir)
  })
  afterEach(() => {
    closeCaches()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("an entry SQLite cannot store does not discard the other writes", async () => {
    const a = getCache("plugin-a")
    await a.set("deleted", "old")
    persistCaches()
    // (keys that SQLite cannot bind or store are rejected by set(): a trigger makes one row fail)
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(path.join(dir, "caches.sqlite"))
    db.exec(
      "CREATE TRIGGER fail_bad BEFORE INSERT ON cache WHEN NEW.key = 'bad' BEGIN SELECT RAISE(ABORT, 'cannot store'); END",
    )
    db.close()
    // one batch: the bad entry between writes and a delete of other plugins
    await a.set("before", 1)
    await getCache("plugin-b").set("bad", "x")
    await a.set("after", { html: "<p>2</p>" })
    await a.del("deleted")
    persistCaches()
    closeCaches()
    setCacheRoot(dir)
    const next = getCache("plugin-a")
    expect(await next.get("before")).toBe(1)
    expect(await next.get("after")).toEqual({ html: "<p>2</p>" })
    expect(await next.get("deleted")).toBeUndefined()
    expect(await getCache("plugin-b").get("bad")).toBeUndefined()
  })

  it("writes the buffered entries once 32 MB of values were added", async () => {
    const a = getCache("plugin-a")
    persistCaches()
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(path.join(dir, "caches.sqlite"))
    const stored = () => db.prepare("SELECT count(*) AS n FROM cache").get().n
    try {
      // (no timer runs between the awaits: only the size of the buffered values writes them;
      // random bytes, which are stored uncompressed)
      await a.set("1", randomBytes(12 * 2 ** 20))
      await a.set("2", randomBytes(12 * 2 ** 20))
      expect(stored()).toBe(0)
      await a.set("3", randomBytes(12 * 2 ** 20))
      expect(stored()).toBe(3)
    } finally {
      db.close()
    }
  })
})
