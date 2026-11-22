import { describe, expect, it } from "vitest"
import { SHOW_LIMITS, type Shown } from "../src/protocol"
import { show } from "../src/show"

const roundTrip = (shown: Shown) => JSON.parse(JSON.stringify(shown)) as Shown

/** shows the value and checks that the result is strict JSON */
function shown(value: unknown, options?: Parameters<typeof show>[1]): Shown {
  const result = show(value, options)
  expect(roundTrip(result)).toStrictEqual(result)
  return result
}

describe("show (the Shown serializer)", () => {
  it("shows primitives, including numbers JSON can't hold", () => {
    expect(shown(null)).toEqual({ t: "null" })
    expect(shown(undefined)).toEqual({ t: "undefined" })
    expect(shown(true)).toEqual({ t: "bool", v: true })
    expect(shown(1.5)).toEqual({ t: "num", v: 1.5 })
    expect(shown(0)).toEqual({ t: "num", v: 0 })
    expect(shown(-0)).toEqual({ t: "num", special: "-0" })
    expect(shown(NaN)).toEqual({ t: "num", special: "NaN" })
    expect(shown(Infinity)).toEqual({ t: "num", special: "Infinity" })
    expect(shown(-Infinity)).toEqual({ t: "num", special: "-Infinity" })
    expect(shown(2n ** 70n)).toEqual({ t: "bigint", v: "1180591620717411303424" })
    expect(shown("hi")).toEqual({ t: "str", v: "hi", len: 2 })
    expect(shown(Symbol("s"))).toEqual({ t: "other", v: "Symbol(s)" })
    expect(shown(function named() {})).toEqual({ t: "other", v: "function named" })
  })

  it("cuts long strings", () => {
    const long = "x".repeat(SHOW_LIMITS.string + 5)
    expect(shown(long)).toEqual({ t: "str", v: "x".repeat(SHOW_LIMITS.string), len: long.length })
  })

  it("shows dates, regexps and errors", () => {
    expect(shown(new Date("2020-01-02T03:04:05.000Z"))).toEqual({
      t: "date",
      v: "2020-01-02T03:04:05.000Z",
    })
    expect(shown(new Date(NaN))).toEqual({ t: "date", v: null })
    expect(shown(/a+b/gi)).toEqual({ t: "regexp", v: "/a+b/gi" })
    expect(shown(new TypeError("bad"))).toEqual({ t: "error", name: "TypeError", message: "bad" })
    class MyError extends Error {
      override name = "MyError"
    }
    expect(shown(new MyError("mine"))).toEqual({ t: "error", name: "MyError", message: "mine" })
  })

  it("shows bytes as hex of the first 64 bytes", () => {
    expect(shown(Buffer.from([1, 2, 255]))).toEqual({
      t: "bytes",
      ctor: "Buffer",
      len: 3,
      hex: "0102ff",
    })
    expect(shown(new Uint8Array(100).fill(0xab))).toEqual({
      t: "bytes",
      ctor: "Uint8Array",
      len: 100,
      hex: "ab".repeat(64),
    })
    expect(shown(new Uint16Array([1]))).toEqual({
      t: "bytes",
      ctor: "Uint16Array",
      len: 2,
      hex: "0100",
    })
    expect(shown(new Uint8Array([7, 8]).buffer)).toEqual({
      t: "bytes",
      ctor: "ArrayBuffer",
      len: 2,
      hex: "0708",
    })
    const view = new DataView(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2)
    expect(shown(view)).toEqual({ t: "bytes", ctor: "DataView", len: 2, hex: "0203" })
    // a subarray: only its bytes
    expect(shown(Buffer.from([1, 2, 3, 4]).subarray(2))).toMatchObject({ len: 2, hex: "0304" })
  })

  it("shows arrays (sparse ones too), plain objects and class instances", () => {
    expect(shown([1, "a"])).toEqual({
      t: "arr",
      len: 2,
      offset: 0,
      items: [
        { t: "num", v: 1 },
        { t: "str", v: "a", len: 1 },
      ],
      more: 0,
    })
    // oxlint-disable-next-line no-sparse-arrays
    expect(shown([1, , 3])).toMatchObject({
      items: [{ t: "num" }, { t: "other", v: "<empty>" }, { t: "num" }],
    })
    expect(shown({ a: 1 })).toEqual({
      t: "obj",
      size: 1,
      offset: 0,
      entries: [["a", { t: "num", v: 1 }]],
      more: 0,
    })
    expect(shown(Object.create(null))).toEqual({
      t: "obj",
      size: 0,
      offset: 0,
      entries: [],
      more: 0,
    })
    class Point {
      x = 1
      y = 2
    }
    expect(shown(new Point())).toMatchObject({ t: "obj", ctor: "Point", size: 2 })
    // (an anonymous class)
    const anonymous = new (class {
      v = 1
    })()
    expect(shown(anonymous)).toMatchObject({ t: "obj", ctor: "Object" })
  })

  it("keeps keys like __proto__ and $ as data", () => {
    const value = JSON.parse('{"__proto__": {"x": 1}, "$": 2, "constructor": 3}')
    const result = shown(value)
    expect(result).toMatchObject({ t: "obj", size: 3 })
    expect((result as Extract<Shown, { t: "obj" }>).entries.map(([k]) => k)).toEqual([
      "__proto__",
      "$",
      "constructor",
    ])
    expect(roundTrip(result)).toEqual(result)
  })

  it("shows maps and sets, paged from an offset", () => {
    const map = new Map<unknown, unknown>([
      ["a", 1],
      [{ k: 1 }, [2]],
    ])
    expect(shown(map)).toEqual({
      t: "map",
      size: 2,
      offset: 0,
      entries: [
        [
          { t: "str", v: "a", len: 1 },
          { t: "num", v: 1 },
        ],
        [
          { t: "obj", size: 1, offset: 0, entries: [["k", { t: "num", v: 1 }]], more: 0 },
          { t: "arr", len: 1, offset: 0, items: [{ t: "num", v: 2 }], more: 0 },
        ],
      ],
      more: 0,
    })
    const set = new Set(Array.from({ length: 250 }, (_, i) => i))
    expect(shown(set)).toMatchObject({ t: "set", size: 250, offset: 0, more: 150 })
    const page = shown(set, { offset: 200 }) as Extract<Shown, { t: "set" }>
    expect(page).toMatchObject({ offset: 200, more: 0 })
    expect(page.items).toHaveLength(50)
    expect(page.items[0]).toEqual({ t: "num", v: 200 })
    const bigMap = new Map(Array.from({ length: 150 }, (_, i) => [i, i]))
    const mapPage = shown(bigMap, { offset: 100 }) as Extract<Shown, { t: "map" }>
    expect(mapPage).toMatchObject({ size: 150, offset: 100, more: 0 })
    expect(mapPage.entries[0]![0]).toEqual({ t: "num", v: 100 })
  })

  it("pages arrays and objects at SHOW_LIMITS.items", () => {
    const array = Array.from({ length: 230 }, (_, i) => i)
    expect(shown(array)).toMatchObject({ len: 230, offset: 0, more: 130 })
    const page = shown(array, { offset: 200 }) as Extract<Shown, { t: "arr" }>
    expect(page).toMatchObject({ offset: 200, more: 0 })
    expect(page.items).toHaveLength(30)
    const object = Object.fromEntries(array.map((i) => [`k${i}`, i]))
    const objectPage = shown(object, { offset: 100 }) as Extract<Shown, { t: "obj" }>
    expect(objectPage).toMatchObject({ size: 230, offset: 100, more: 30 })
    expect(objectPage.entries[0]![0]).toBe("k100")
  })

  it("shows cycles and shared references as refs to the path where they are shown", () => {
    const shared = { s: 1 }
    const value: Record<string, unknown> = { a: shared, b: [shared] }
    value.self = value
    const result = shown(value) as Extract<Shown, { t: "obj" }>
    expect(result.entries[1]![1]).toEqual({
      t: "arr",
      len: 1,
      offset: 0,
      items: [{ t: "ref", path: ["a"] }],
      more: 0,
    })
    expect(result.entries[2]![1]).toEqual({ t: "ref", path: [] })
    // with a base path (a value shown on its own) and seen ancestors
    const sub = shown(shared, { path: ["x", 0], seen: new Map([[value, ["root"]]]) })
    expect(sub).toMatchObject({ t: "obj" })
    const back = shown({ up: value }, { path: ["p"], seen: new Map([[value, []]]) })
    expect(back).toMatchObject({ entries: [["up", { t: "ref", path: [] }]] })
    // map keys and values
    const key = { k: 1 }
    const map = shown(new Map([[key, key]])) as Extract<Shown, { t: "map" }>
    expect(map.entries[0]![1]).toEqual({ t: "ref", path: [0, 0] })
  })

  it("elides values below SHOW_LIMITS.depth", () => {
    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 10; i++) deep = { d: deep }
    let node = shown(deep)
    let depth = 0
    while (node.t === "obj") {
      node = node.entries[0]![1]
      depth++
    }
    expect(depth).toBe(SHOW_LIMITS.depth + 1)
    expect(node).toEqual({ t: "elided", kind: "depth", preview: "{1}" })
  })

  it("elides values once the budget is spent", () => {
    const value = Array.from({ length: 100 }, () => Array.from({ length: 100 }, (_, i) => i))
    const result = shown(value) as Extract<Shown, { t: "arr" }>
    const json = JSON.stringify(result)
    expect(json).toContain('"kind":"budget"')
    let values = 0
    const count = (s: Shown) => {
      if (s.t === "elided") return
      values++
      if (s.t === "arr") s.items.forEach(count)
    }
    count(result)
    expect(values).toBeLessThanOrEqual(SHOW_LIMITS.budget)
    expect(result.items.at(-1)).toEqual({ t: "elided", kind: "budget", preview: "Array(100)" })
    expect(shown([1, 2, 3], { budget: 2 })).toMatchObject({
      items: [{ t: "num", v: 1 }, { t: "elided", kind: "budget", preview: "2" }, { t: "elided" }],
    })
  })

  it("never invokes getters, toJSON or other methods of the value", () => {
    let calls = 0
    const trap = () => {
      calls++
      return "called"
    }
    const object = {
      plain: 1,
      get getter() {
        return trap()
      },
      toJSON: trap,
    }
    Object.defineProperty(object, "hidden", { get: trap, enumerable: false })
    class Thing {
      get computed() {
        return trap()
      }
      own = 1
    }
    const thing = new Thing()
    Object.defineProperty(thing, "constructor", { get: trap })
    const date = new Date(0)
    Object.defineProperty(date, "toISOString", { value: trap })
    Object.defineProperty(date, "getTime", { value: trap })
    const re = /x/g
    Object.defineProperty(re, "source", { get: trap })
    Object.defineProperty(re, "flags", { get: trap })
    const map = new Map([[1, 2]])
    Object.defineProperty(map, "size", { get: trap })
    Object.defineProperty(map, "entries", { value: trap })
    Object.defineProperty(map, Symbol.iterator, { value: trap })
    const bytes = new Uint8Array([1])
    Object.defineProperty(bytes, "length", { get: trap })
    Object.defineProperty(bytes, "buffer", { get: trap })
    const error = new Error("e")
    Object.defineProperty(error, "message", { get: trap })
    const proxy = new Proxy(
      {},
      { get: trap, ownKeys: () => (trap(), []), getPrototypeOf: () => (trap(), null) },
    )
    const result = shown({ object, thing, date, re, map, bytes, error, proxy })
    expect(calls).toBe(0)
    const entries = Object.fromEntries((result as Extract<Shown, { t: "obj" }>).entries)
    expect(entries.object).toMatchObject({
      entries: [
        ["plain", { t: "num", v: 1 }],
        ["getter", { t: "other", v: "[Getter]" }],
        ["toJSON", { t: "other", v: "function trap" }],
      ],
    })
    expect(entries.thing).toMatchObject({ t: "obj", entries: [["own", { t: "num", v: 1 }]] })
    expect(entries.date).toEqual({ t: "date", v: "1970-01-01T00:00:00.000Z" })
    expect(entries.re).toEqual({ t: "regexp", v: "/x/g" })
    expect(entries.map).toMatchObject({ t: "map", size: 1 })
    expect(entries.bytes).toMatchObject({ t: "bytes", len: 1, hex: "01" })
    expect(entries.error).toMatchObject({ t: "error", message: "" })
    expect(entries.proxy).toEqual({ t: "other", v: "Proxy" })
  })

  it("survives a JSON round trip unchanged for a value with every variant", () => {
    const value: Record<string, unknown> = {
      n: [null, undefined, true, 1, -0, NaN, Infinity, -Infinity, 3n, "s"],
      d: [new Date(0), new Date(NaN), /r/],
      b: Buffer.from("hi"),
      m: new Map([[1, new Set([2])]]),
      e: new RangeError("r"),
      f: () => {},
    }
    value.cycle = value
    shown(value)
  })
})
