import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { closeCaches, getCache, persistCaches, setCacheRoot } from "../src/node/cache"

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

  // (null: the key column is NOT NULL; undefined: node:sqlite cannot bind it)
  it.each([null, undefined])(
    "an entry SQLite cannot store (key %s) does not discard the other writes",
    async (badKey) => {
      const a = getCache("plugin-a")
      await a.set("deleted", "old")
      persistCaches()
      // one batch: the bad entry between writes and a delete of other plugins
      await a.set("before", 1)
      await getCache("plugin-b").set(badKey as any, "x")
      await a.set("after", { html: "<p>2</p>" })
      await a.del("deleted")
      persistCaches()
      closeCaches()
      setCacheRoot(dir)
      const next = getCache("plugin-a")
      expect(await next.get("before")).toBe(1)
      expect(await next.get("after")).toEqual({ html: "<p>2</p>" })
      expect(await next.get("deleted")).toBeUndefined()
    },
  )
})
