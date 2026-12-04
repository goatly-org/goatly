import { describe, expect, it } from "vitest"
import { NodeCache } from "../src/node/datastore/logfile/cache"
import { LruCache } from "../../goatly-datastore-sqlite/src/lru"
import { detachString, detachValue } from "../src/node/utils/strings"

describe("decoded-node caches bounded by bytes", () => {
  it("NodeCache keeps about maxBytes of entries (two generations)", () => {
    const cache = new NodeCache<number>(1000, 1000)
    for (let i = 0; i < 100; i++) cache.set(`n${i}`, i, 100)
    // (a generation holds up to half: at most 1,000 bytes together)
    expect(cache.bytes).toBeLessThanOrEqual(1000)
    expect(cache.size).toBeLessThanOrEqual(10)
    expect(cache.get("n99")).toBe(99)
    expect(cache.get("n0")).toBeUndefined()
    // an entry larger than a generation is not kept (it would push out all others)
    cache.set("big", -1, 600)
    expect(cache.peek("big")).toBeUndefined()
    expect(cache.get("n99")).toBe(99)
    // replacing and deleting entries keeps the count of bytes
    cache.set("n99", 99, 300)
    cache.delete("n99")
    cache.clear()
    expect(cache.bytes).toBe(0)
    // without sizes: by count, as before
    const counted = new NodeCache<number>(10)
    for (let i = 0; i < 100; i++) counted.set(`n${i}`, i)
    expect(counted.size).toBeLessThanOrEqual(10)
  })

  it("NodeCache with secondRead keeps what is read again, and the last few values read once", () => {
    const cache = new NodeCache<{ id: number }>(1000, 1_000_000, { secondRead: true })
    // nodes read once – the pages of a build – stay for the next reads only
    const first = { id: 0 }
    cache.set("n0", first, 100)
    expect(cache.get("n0")).toBe(first)
    for (let i = 1; i < 500; i++) cache.set(`n${i}`, { id: i }, 100)
    expect(cache.size).toBeLessThanOrEqual(32)
    expect(cache.get("n0")).toBeUndefined()
    expect(cache.get("n499")?.id).toBe(499)
    // a node that is decoded a second time is kept ...
    const author = { id: -1 }
    cache.set("author", { id: -1 }, 100)
    for (let i = 500; i < 600; i++) cache.set(`n${i}`, { id: i }, 100)
    expect(cache.get("author")).toBeUndefined()
    cache.set("author", author, 100)
    // ... while thousands of others are read once
    for (let i = 600; i < 6000; i++) cache.set(`n${i}`, { id: i }, 100)
    expect(cache.get("author")).toBe(author)
    expect(cache.peek("author")).toBe(author)
    expect(cache.size).toBeLessThanOrEqual(33)
    // its bytes count, it can be replaced and deleted
    expect(cache.bytes).toBeLessThanOrEqual(33 * 100)
    cache.set("author", { id: -2 }, 200)
    expect(cache.get("author")?.id).toBe(-2)
    cache.delete("author")
    expect(cache.get("author")).toBeUndefined()
    // (a key is remembered for 8 times the entries the cache keeps: not for ever)
    cache.set("early", { id: 1 }, 100)
    for (let i = 0; i < 20_000; i++) cache.set(`m${i}`, { id: i }, 100)
    cache.set("early", { id: 1 }, 100)
    for (let i = 0; i < 100; i++) cache.set(`k${i}`, { id: i }, 100)
    expect(cache.get("early")).toBeUndefined()
    // cleared, the keys stay remembered: what is read again afterwards is kept at once
    cache.set("settings", { id: 7 }, 100)
    cache.clear()
    expect(cache.size).toBe(0)
    expect(cache.bytes).toBe(0)
    cache.set("settings", { id: 7 }, 100)
    for (let i = 0; i < 100; i++) cache.set(`j${i}`, { id: i }, 100)
    expect(cache.get("settings")?.id).toBe(7)
  })

  it("NodeCache with secondRead stays within a small size, and never keeps a too large value", () => {
    // (a cache of a few entries: the values read once are no more than that)
    const few = new NodeCache<number>(4, Infinity, { secondRead: true })
    for (let i = 0; i < 100; i++) few.set(`n${i}`, i)
    expect(few.size).toBeLessThanOrEqual(4)
    for (let round = 0; round < 2; round++) for (let i = 0; i < 100; i++) few.set(`r${i % 3}`, i)
    expect(few.size).toBeLessThanOrEqual(4 + 4)
    expect(few.get("r0")).toBe(99)
    // by bytes: values read once take 4 MB at most, and at most the cache's own bytes
    const bytes = new NodeCache<number>(1000, 1000, { secondRead: true })
    for (let i = 0; i < 100; i++) bytes.set(`n${i}`, i, 100)
    expect(bytes.bytes).toBeLessThanOrEqual(1000)
    // a value larger than a generation: neither kept once nor twice
    bytes.set("big", 1, 600)
    bytes.set("big", 1, 600)
    expect(bytes.peek("big")).toBeUndefined()
    // larger than the values read once may be, it is still kept when it is read again
    const large = new NodeCache<number>(1000, 64 * 1024 * 1024, { secondRead: true })
    large.set("doc", 1, 3 * 1024 * 1024)
    expect(large.peek("doc")).toBeUndefined()
    large.set("doc", 1, 3 * 1024 * 1024)
    expect(large.get("doc")).toBe(1)
  })

  it("the SQLite store's LRU keeps about maxBytes of entries", () => {
    const cache = new LruCache<string, number>(1000, 1000)
    for (let i = 0; i < 100; i++) cache.set(`n${i}`, i, 100)
    expect(cache.bytes).toBe(1000)
    expect(cache.size).toBe(10)
    expect(cache.get("n90")).toBe(90)
    cache.set("n100", 100, 100)
    // (n90 was used: n91 is the least recently used one)
    expect(cache.peek("n91")).toBeUndefined()
    expect(cache.peek("n90")).toBe(90)
    cache.set("big", -1, 600)
    expect(cache.peek("big")).toBeUndefined()
    cache.delete("n90")
    expect(cache.bytes).toBe(900)
  })
})

describe("detachString", () => {
  it("returns an equal string, also with non-Latin-1 characters and lone surrogates", () => {
    for (const s of [
      "",
      "a",
      "short",
      "0b5c-7a1d-4f3e-9c2b-1a2b3c4d5e6f",
      "émoji 🎉 ünïcode",
      "\ud800x",
    ]) {
      expect(detachString(s)).toBe(s)
      expect(detachString(s.slice(1))).toBe(s.slice(1))
    }
  })

  it("copies plain data, keeping other objects", () => {
    const date = new Date(0)
    const buffer = Buffer.from("x")
    const value = { a: ["x".repeat(20), 1, null], b: { c: "y".repeat(30), date, buffer } }
    const copy = detachValue(value)
    expect(copy).toEqual(value)
    expect(copy).not.toBe(value)
    expect(copy.b.date).toBe(date)
    expect(copy.b.buffer).toBe(buffer)
  })
})
