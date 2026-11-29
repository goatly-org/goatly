import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import v8 from "node:v8"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  closeCaches,
  commitCacheRun,
  getCache,
  getCacheRun,
  persistCaches,
  releaseCaches,
  setCacheRoot,
  startCacheRun,
} from "../src/node/cache"
import { reporter } from "../src/node/reporter"
import {
  createSelfContainedNodeCodec,
  createSelfContainedNodeDecoder,
  encodeReused,
} from "../src/node/datastore/codec"

const require = createRequire(import.meta.url)

class Money {
  #cents: number
  constructor(cents: number) {
    this.#cents = cents
  }
  toJSON() {
    return { cents: this.#cents }
  }
}

class Doc {
  title = "t"
  render() {
    return this.title
  }
}

describe.each(["SQLite", "memory"])("plugin cache values (%s backend)", (backend) => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-values-"))
    // (a file where the plugin cache's directory goes: the entries are kept in memory)
    if (backend === "memory") fs.writeFileSync(path.join(dir, "caches-lsm"), "")
    vi.spyOn(reporter, "warn").mockImplementation(() => {})
    setCacheRoot(dir)
    startCacheRun()
  })
  afterEach(() => {
    closeCaches()
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // the next reads come from the backend (SQLite, or the memory backend's entries), not from the
  // decoded copies
  const fromBackend = () => {
    persistCaches()
    releaseCaches()
  }
  // (the memory backend keeps nothing between runs: there, the next reads come from its entries)
  const nextRun = async () => {
    if (backend === "memory") return releaseCaches()
    await commitCacheRun()
    closeCaches()
    setCacheRoot(dir)
    startCacheRun()
  }

  it("changing an object after set() does not change what get() returns", async () => {
    const a = getCache("plugin-a")
    const value = { ids: [1], nested: { n: 1 } }
    const expected = { ids: [1], nested: { n: 1 } }
    expect(await a.set("key", value)).toBe(value)
    value.ids.push(2)
    // before the write (from the write buffer)
    const read = await a.get("key")
    expect(read).toEqual(expected)
    expect(read).not.toBe(value)
    // (decoded once: the thread's readers share the decoded value, like getNode())
    expect(await a.get("key")).toBe(read)
    value.nested.n = 2
    persistCaches()
    expect(await a.get("key")).toEqual(expected)
    fromBackend()
    expect(await a.get("key")).toEqual(expected)
    await nextRun()
    expect(await getCache("plugin-a").get("key")).toEqual(expected)
    // a set() replaces the decoded value
    await getCache("plugin-a").set("key", value)
    expect(await getCache("plugin-a").get("key")).toEqual({ ids: [1, 2], nested: { n: 2 } })
  })

  it("stores a URL and class instances like the node stores do", async () => {
    const a = getCache("plugin-a")
    await a.set("key", {
      url: new URL("https://example.com/a?b=1"),
      money: new Money(1999),
      doc: new Doc(),
    })
    const check = (value: any) => {
      // what toJSON() returns, class instances without it lose their prototype (and methods)
      expect(value).toStrictEqual({
        url: "https://example.com/a?b=1",
        money: { cents: 1999 },
        doc: { title: "t" },
      })
    }
    check(await a.get("key"))
    fromBackend()
    check(await a.get("key"))
    await nextRun()
    check(await getCache("plugin-a").get("key"))
    expect(new URL((await getCache("plugin-a").get("key")).url).searchParams.get("b")).toBe("1")
  })

  it("keeps Map, Set, Date, Buffer and BigInt values (as copies)", async () => {
    const a = getCache("plugin-a")
    const value = {
      map: new Map<string, unknown>([["a", { n: 1 }]]),
      set: new Set([1, "2"]),
      date: new Date(0),
      buffer: Buffer.from("hey"),
      bigint: 10n,
      large: 2n ** 70n,
      typed: new Float64Array([1.5]),
      regexp: /a+/g,
    }
    await a.set("key", value)
    value.map.set("b", 2)
    value.set.add(3)
    value.date.setTime(1000)
    value.buffer.write("HEY")
    const check = (read: any) => {
      expect(read.map).toBeInstanceOf(Map)
      expect([...read.map]).toEqual([["a", { n: 1 }]])
      expect(read.set).toBeInstanceOf(Set)
      expect([...read.set]).toEqual([1, "2"])
      expect(read.date).toBeInstanceOf(Date)
      expect(read.date.getTime()).toBe(0)
      expect(Buffer.isBuffer(read.buffer)).toBe(true)
      expect(read.buffer.toString()).toBe("hey")
      expect(read.bigint).toBe(10n)
      expect(read.large).toBe(2n ** 70n)
      expect(read.typed).toBeInstanceOf(Float64Array)
      expect([...read.typed]).toEqual([1.5])
      expect(read.regexp).toEqual(/a+/g)
    }
    check(await a.get("key"))
    fromBackend()
    check(await a.get("key"))
    await nextRun()
    const read = await getCache("plugin-a").get("key")
    check(read)
    // (not a view of a shared buffer)
    expect(read.buffer.buffer.byteLength).toBe(read.buffer.byteLength)
  })

  it("reads back values with many records of the same shapes, like ASTs", async () => {
    // (more than 3 records of a shape: where msgpackr's default decoder compiles a reader)
    const point = (offset: number) => ({ line: 1, column: offset + 1, offset })
    const ast = {
      type: "root",
      children: Array.from({ length: 50 }, (_, i) => ({
        type: i % 2 ? "text" : "emphasis",
        value: `word ${i}`,
        position: { start: point(i * 10), end: point(i * 10 + 6) },
        ...(i % 7 ? {} : { data: { hProperties: { id: `w${i}` } } }),
      })),
      shared: undefined as unknown,
    }
    ast.shared = ast.children[3]
    const a = getCache("plugin-a")
    await a.set("ast", ast)
    fromBackend()
    const read = await a.get("ast")
    expect(read).toEqual(ast)
    // (references within a value are kept)
    expect(read.shared).toBe(read.children[3])
    await nextRun()
    expect(await getCache("plugin-a").get("ast")).toEqual(ast)
  })

  it("stores large typed arrays without walking their elements", async () => {
    const a = getCache("plugin-a")
    // 12 MB each (checked element by element before encoding, they took up to a second), 24 MB in
    // all: below the 32 MB that make the write buffer be written, so the first reads come from it
    const bytes = new Uint8Array(12 * 2 ** 20)
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) % 256
    const floats = new Float32Array(3 * 2 ** 20)
    for (let i = 0; i < floats.length; i += 1024) floats[i] = i / 1024 + 0.5
    // (a field of their own that counts how often their fields are read: the encoder ignores it)
    let reads = 0
    for (const array of [bytes, floats])
      Object.defineProperty(array, "probe", { enumerable: true, get: () => (reads++, 0) })
    const expected = { bytes: bytes.slice(), floats: floats.slice() }
    await a.set("bytes", bytes)
    await a.set("index", { embeddings: floats })
    expect(reads).toBe(0)
    bytes[0] = 255
    floats[0] = -1
    const sameBytes = (read: ArrayBufferView, other: ArrayBufferView) =>
      Buffer.from(read.buffer, read.byteOffset, read.byteLength).equals(
        Buffer.from(other.buffer, other.byteOffset, other.byteLength),
      )
    const check = async (cache: ReturnType<typeof getCache>) => {
      const read = await cache.get("bytes")
      expect(read).toBeInstanceOf(Uint8Array)
      expect(sameBytes(read, expected.bytes)).toBe(true)
      const { embeddings } = await cache.get("index")
      expect(embeddings).toBeInstanceOf(Float32Array)
      expect(sameBytes(embeddings, expected.floats)).toBe(true)
    }
    await check(a)
    fromBackend()
    await check(a)
    await nextRun()
    await check(getCache("plugin-a"))
  })

  it("drops functions, symbols and cycles like createNode", async () => {
    const a = getCache("plugin-a")
    const value: any = { id: 1, resolve: () => 1, nested: { keep: "x", fn() {}, s: Symbol("s") } }
    value.nested.self = value
    await a.set("key", value)
    await a.set("fn", () => 1)
    const expected = { id: 1, nested: { keep: "x" } }
    const check = async (cache: ReturnType<typeof getCache>) => {
      const read = await cache.get("key")
      // (no keys with undefined values either)
      expect(read).toStrictEqual(expected)
      expect(await cache.get("fn")).toBeUndefined()
    }
    await check(a)
    fromBackend()
    await check(a)
    await nextRun()
    await check(getCache("plugin-a"))
  })

  it("rejects set() for a value that can't be encoded and keeps the previous value", async () => {
    const a = getCache("plugin-a")
    await a.set("key", "old")
    persistCaches()
    await a.set("before", 1)
    // (a symbol in a Map: createNode's sanitizing doesn't look into Maps, msgpackr can't encode it)
    await expect(a.set("key", new Map([["k", Symbol("s")]]))).rejects.toThrow(
      'cache "plugin-a": could not encode the value of key "key": Unknown type: symbol',
    )
    const unencodable = new (class {
      toJSON() {
        throw new Error("no JSON")
      }
    })()
    await expect(a.set("key", { nested: unencodable })).rejects.toThrow(
      'cache "plugin-a": could not encode the value of key "key": no JSON',
    )
    await a.set("after", 2)
    expect(await a.get("key")).toBe("old")
    fromBackend()
    expect(await a.get("key")).toBe("old")
    await nextRun()
    const next = getCache("plugin-a")
    expect(await next.get("key")).toBe("old")
    expect(await next.get("before")).toBe(1)
    expect(await next.get("after")).toBe(2)
  })
})

describe("plugin cache manifest version", () => {
  let dir: string
  let lsm: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-version-"))
    lsm = path.join(dir, "caches-lsm")
    setCacheRoot(dir)
  })
  afterEach(() => {
    closeCaches()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const open = (file: string, options = {}) => {
    const { DatabaseSync } = require("node:sqlite")
    return new DatabaseSync(path.join(lsm, file), options)
  }

  // 0: no version set; 99: a later version
  it.each([0, 99])(
    "empties a manifest of user_version %i: the run files it lists are not read",
    async (version) => {
      fs.mkdirSync(lsm)
      // (run 1: the id the emptied manifest gives the next run)
      const run = open("run-1.sqlite")
      run.exec(
        "CREATE TABLE cache (name TEXT NOT NULL, key TEXT NOT NULL, value BLOB, tombstone INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, key))",
      )
      run.exec("CREATE TABLE cache_resets (name TEXT PRIMARY KEY)")
      const insert = run.prepare("INSERT INTO cache (name, key, value) VALUES (?, ?, ?)")
      insert.run("plugin-a", "key", v8.serialize({ html: "<p>old</p>" }))
      insert.run("plugin-b", "key", v8.serialize("b"))
      run.close()
      const meta = open("meta.sqlite")
      meta.exec("CREATE TABLE cache_runs (id INTEGER PRIMARY KEY AUTOINCREMENT)")
      meta.exec(
        "CREATE TABLE files (run INTEGER PRIMARY KEY, file TEXT NOT NULL, bytes INTEGER, committed INTEGER NOT NULL)",
      )
      meta.exec("INSERT INTO cache_runs (id) VALUES (1)")
      meta.exec("INSERT INTO files (run, file, bytes, committed) VALUES (1, 'run-1.sqlite', 0, 1)")
      meta.exec(`PRAGMA user_version = ${version}`)
      meta.close()

      startCacheRun()
      const a = getCache("plugin-a")
      expect(await a.get("key")).toBeUndefined()
      expect(await getCache("plugin-b").get("key")).toBeUndefined()
      await a.set("new", { html: "<p>new</p>" })
      await commitCacheRun()
      closeCaches()

      const raw = open("meta.sqlite", { readOnly: true })
      expect(raw.prepare("PRAGMA user_version").get().user_version).toBe(1)
      raw.close()
      // (the new run 1 got a new file, without the stale rows of the one the old manifest listed)
      const reused = open("run-1.sqlite", { readOnly: true })
      expect(
        reused.prepare("SELECT count(*) AS n FROM cache WHERE name = 'plugin-b'").get().n,
      ).toBe(0)
      reused.close()
      // the current version is kept
      setCacheRoot(dir)
      startCacheRun()
      expect(await getCache("plugin-a").get("new")).toEqual({ html: "<p>new</p>" })
      expect(await getCache("plugin-a").get("key")).toBeUndefined()
    },
  )

  it("a value that can't be decoded is a miss", async () => {
    startCacheRun()
    await getCache("plugin-a").set("new", 1)
    persistCaches()
    const runs = fs.readdirSync(lsm).filter((f) => f.startsWith("run-"))
    const raw = open(runs[0]!)
    raw
      .prepare("INSERT INTO cache (name, key, value) VALUES (?, ?, ?)")
      .run("plugin-a", "truncated", v8.serialize("x".repeat(100)).subarray(0, 50))
    raw.close()
    await commitCacheRun()
    closeCaches()
    setCacheRoot(dir)
    startCacheRun()
    expect(await getCache("plugin-a").get("new")).toBe(1)
    expect(await getCache("plugin-a").get("truncated")).toBeUndefined()
  })
})

describe("plugin cache value compression", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-compression-"))
    setCacheRoot(dir)
    startCacheRun()
  })
  afterEach(() => {
    closeCaches()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** the file of the current run (the run files are in caches-lsm) */
  const runFile = (run = getCacheRun()) => path.join(dir, "caches-lsm", `run-${run}.sqlite`)
  /** the current run's stored values */
  const stored = () => {
    persistCaches()
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(runFile(), { readOnly: true })
    const rows = db.prepare("SELECT key, value FROM cache").all() as {
      key: string
      value: Uint8Array
    }[]
    db.close()
    return Object.fromEntries(rows.map((row) => [row.key, Buffer.from(row.value)]))
  }
  /** commits the run and starts the next one in a new connection; returns the committed run */
  const nextRun = async () => {
    const run = getCacheRun()
    await commitCacheRun()
    closeCaches()
    setCacheRoot(dir)
    startCacheRun()
    return run
  }
  // an AST-like value of a few KB that compresses well
  const ast = (n: number) => ({
    type: "root",
    children: Array.from({ length: n }, (_, i) => ({
      type: "paragraph",
      children: [{ type: "text", value: `paragraph ${i} of a post` }],
      position: { start: { line: i, column: 1 }, end: { line: i, column: 30 } },
    })),
    date: new Date(0),
    bytes: Buffer.from("abc"),
  })

  it("stores large values compressed and small ones as they are, and reads both back", async () => {
    const cache = getCache("plugin")
    await cache.set("large", ast(100))
    await cache.set("small", { n: 1 })
    const rows = stored()
    expect(rows.large[0]).toBe(0xc1)
    expect(rows.small[0]).not.toBe(0xc1)
    const encoded = encodeReused(createSelfContainedNodeCodec(), ast(100)).length
    expect(rows.large.length).toBeLessThan(encoded / 2)
    await nextRun()
    expect(await getCache("plugin").get("large")).toEqual(ast(100))
    expect(await getCache("plugin").get("small")).toEqual({ n: 1 })
  })

  it("reads values an earlier version wrote uncompressed", async () => {
    // (a run file of an earlier version: every value encoded, none compressed)
    await getCache("plugin").set("small", { n: 1 })
    const committed = await nextRun()
    closeCaches()
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(runFile(committed))
    db.prepare("INSERT INTO cache (name, key, value) VALUES (?, ?, ?)").run(
      "plugin",
      "before",
      Buffer.from(encodeReused(createSelfContainedNodeCodec(), ast(100))),
    )
    db.close()
    setCacheRoot(dir)
    startCacheRun()
    expect(await getCache("plugin").get("before")).toEqual(ast(100))
    // (rewritten compressed)
    await getCache("plugin").set("before", ast(100))
    expect(stored().before[0]).toBe(0xc1)
    await nextRun()
    expect(await getCache("plugin").get("before")).toEqual(ast(100))
  })

  it("keeps a value that does not compress as it is", async () => {
    const random = crypto.getRandomValues(new Uint8Array(8192))
    await getCache("plugin").set("random", random)
    expect(stored().random[0]).not.toBe(0xc1)
    await nextRun()
    expect(await getCache("plugin").get("random")).toEqual(random)
  })

  it("reads a damaged compressed value as a miss", async () => {
    await getCache("plugin").set("large", ast(100))
    const value = stored().large
    const committed = await nextRun()
    closeCaches()
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(runFile(committed))
    db.prepare("UPDATE cache SET value = ? WHERE key = 'large'").run(value.subarray(0, 40))
    db.close()
    setCacheRoot(dir)
    startCacheRun()
    expect(await getCache("plugin").get("large")).toBeUndefined()
  })
})

describe("the plugin cache's decoder on Bun (msgpackr's no-eval build)", () => {
  const codec = createSelfContainedNodeCodec()
  // (the Bun decoder, on any runtime)
  const decoder = createSelfContainedNodeDecoder(codec, true)
  const roundTrip = (value: unknown) => decoder.unpack(Buffer.from(encodeReused(codec, value)))
  const point = (offset: number) => ({ line: 1, column: offset + 1, offset })
  const ast = (n: number) => ({
    type: "root",
    children: Array.from({ length: n }, (_, i) => ({
      type: i % 2 ? "text" : "emphasis",
      value: `word ${i}`,
      position: { start: point(i * 10), end: point(i * 10 + 6) },
    })),
  })

  it("decodes what the codec encodes, small and large values (the latter with the codec)", () => {
    const shared = { id: "shared" }
    const value = {
      ast: ast(60),
      map: new Map([["a", shared]]),
      set: new Set([1]),
      date: new Date(5),
      buffer: Buffer.from("hey"),
      bigint: 2n ** 70n,
      undefinedField: undefined,
      a: shared,
    }
    const read = roundTrip(value)
    expect(read).toEqual(value)
    expect("undefinedField" in read).toBe(true)
    expect(read.a).toBe(read.map.get("a"))
    expect(Buffer.isBuffer(read.buffer)).toBe(true)
    // larger than 128 KB
    const large = ast(4000)
    const bytes = Buffer.from(encodeReused(codec, large))
    expect(bytes.length).toBeGreaterThan(128 * 1024)
    expect(decoder.unpack(bytes)).toEqual(large)
  })

  it("decodes strings with msgpackr's native extractor when msgpackr has it", async () => {
    const msgpackr = await import("msgpackr")
    const noEval = createRequire(import.meta.url)("msgpackr/unpack-no-eval")
    expect(noEval.isNativeAccelerationEnabled).toBe(msgpackr.isNativeAccelerationEnabled)
    const slugs = Array.from({ length: 500 }, (_, i) => `/posts/some-post-title-number-${i}/`)
    expect(roundTrip(slugs)).toEqual(slugs)
  })

  it("is the codec itself on Node", () => {
    expect(createSelfContainedNodeDecoder(codec, false)).toBe(codec)
  })
})
