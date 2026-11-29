import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  closeCaches,
  getCache,
  persistCaches,
  releaseCaches,
  setCacheRoot,
} from "../src/node/cache"

const require = createRequire(import.meta.url)

/** the rows of caches.sqlite, read with a connection of its own */
function readRows(dir: string): Array<{ name: string; key: unknown; type: string }> {
  const { DatabaseSync } = require("node:sqlite")
  const db = new DatabaseSync(path.join(dir, "caches.sqlite"), { readOnly: true })
  try {
    return db
      .prepare("SELECT name, key, typeof(key) AS type FROM cache ORDER BY name, key")
      .all()
      .map((row: any) => ({ ...row }))
  } finally {
    db.close()
  }
}

describe("plugin cache keys", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-keys-"))
    setCacheRoot(dir)
  })
  afterEach(() => {
    closeCaches()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("a number is the same key as its string form, also after a reopen", async () => {
    const a = getCache("plugin-a")
    await a.set(1, "num")
    await a.set("1", "str")
    await a.set(42, "v42")
    await a.set("1.5", "float")
    // in memory
    expect(await a.get(1)).toBe("str")
    expect(await a.get("42")).toBe("v42")
    expect(await a.get(1.5)).toBe("float")
    // written, from the database (the in-memory values are dropped)
    releaseCaches()
    expect(await a.get(1)).toBe("str")
    expect(await a.get("42")).toBe("v42")
    expect(await a.get(1.5)).toBe("float")
    // stored as the string, not in a runtime-dependent text form of the number
    // (node:sqlite: "42.0")
    expect(readRows(dir)).toEqual([
      { name: "plugin-a", key: "1", type: "text" },
      { name: "plugin-a", key: "1.5", type: "text" },
      { name: "plugin-a", key: "42", type: "text" },
    ])
    // the next run (or a query worker)
    closeCaches()
    setCacheRoot(dir)
    const next = getCache("plugin-a")
    expect(await next.get(1)).toBe("str")
    expect(await next.get("1")).toBe("str")
    expect(await next.get(42)).toBe("v42")
    expect(await next.get("42")).toBe("v42")
    await next.del(42)
    await next.del("1.5")
    expect(await next.get("42")).toBeUndefined()
    expect(await next.get(1.5)).toBeUndefined()
    closeCaches()
    setCacheRoot(dir)
    expect(await getCache("plugin-a").get("42")).toBeUndefined()
    expect(await getCache("plugin-a").get(1.5)).toBeUndefined()
    expect(await getCache("plugin-a").get(1)).toBe("str")
  })

  const invalid: Array<[string, unknown]> = [
    ["undefined", undefined],
    ["null", null],
    ["boolean", true],
    ["bigint", 1n],
    ["symbol", Symbol("key")],
    ["Buffer", Buffer.from("key")],
    ["Uint8Array", new Uint8Array([1, 2])],
    ["ArrayBuffer", new ArrayBuffer(2)],
    ["object", { id: 1 }],
    ["array", ["a", "b"]],
    ["function", () => "key"],
  ]

  it.each(invalid)("rejects a key of type %s in get, set and del", async (type, key) => {
    const a = getCache("plugin-a")
    const calls = {
      get: () => a.get(key as any),
      set: () => a.set(key as any, "x"),
      del: () => a.del(key as any),
    }
    for (const [method, call] of Object.entries(calls)) {
      // a rejected promise, not a synchronous throw
      let result: Promise<unknown> | undefined
      expect(() => (result = call()), method).not.toThrow()
      const error = await result!.then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error, method).toBeInstanceOf(TypeError)
      expect((error as Error).message, method).toBe(
        `cache "plugin-a": keys must be strings or numbers, got ${type}`,
      )
    }
  })

  it("a rejected set does not affect other writes", async () => {
    const a = getCache("plugin-a")
    const b = getCache("plugin-b")
    await a.set("deleted", "old")
    await b.set("key", "kept")
    persistCaches()
    // one write batch: the rejected sets between writes and a delete of another plugin
    await a.set("before", 1)
    await expect(b.set(undefined as any, "x")).rejects.toThrow(TypeError)
    await expect(b.set(null as any, "x")).rejects.toThrow(TypeError)
    await a.set("after", { html: "<p>2</p>" })
    await a.del("deleted")
    // nothing is stored for the rejected keys, not even under their string form
    expect(await b.get("undefined")).toBeUndefined()
    expect(await b.get("null")).toBeUndefined()
    expect(await b.get("key")).toBe("kept")
    persistCaches()
    closeCaches()
    setCacheRoot(dir)
    const next = getCache("plugin-a")
    expect(await next.get("before")).toBe(1)
    expect(await next.get("after")).toEqual({ html: "<p>2</p>" })
    expect(await next.get("deleted")).toBeUndefined()
    expect(readRows(dir)).toEqual([
      { name: "plugin-a", key: "after", type: "text" },
      { name: "plugin-a", key: "before", type: "text" },
      { name: "plugin-b", key: "key", type: "text" },
    ])
  })
})
