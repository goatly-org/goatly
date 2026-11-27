import { describe, expect, it } from "vitest"
import { NodeCache } from "../src/node/datastore/logfile/cache"
import { LruCache } from "../../little-gatsby-datastore-sqlite/src/lru"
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
