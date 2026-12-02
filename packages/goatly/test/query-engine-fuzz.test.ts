import { describe, expect, it } from "vitest"
import picomatch from "picomatch"
import { actionsFor, freshState } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { getNode } from "../src/node/datastore"
import { getValueAt } from "../src/node/engine/materialize"
import { createContentDigest } from "../src/node/utils/content-digest"

/**
 * The engine's filters and sorts (Rust) against the JS query engine goatly had before (its
 * `compileFilter` and `compareAscending`, below as the reference): seeded random node values of
 * every kind – nested objects, lists with holes and nil elements, NaN, -0, Dates – random filters
 * through objects, lists and elemMatch, and sorts of numbers, strings, nil and mixed values give
 * the same nodes in the same order.
 */

type Rng = () => number
function rng(seed: number): Rng {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}
const int = (r: Rng, n: number) => Math.floor(r() * n)
const pick = <T>(r: Rng, list: readonly T[]): T => list[int(r, list.length)]!

const LEAVES: unknown[] = ["x", "y", "", 1, 2, 0, -0, NaN, true, false, null, undefined]

function value(r: Rng, depth: number): unknown {
  const k = int(r, depth > 2 ? 3 : 7)
  if (k <= 2) return pick(r, LEAVES)
  if (k === 3) return Array.from({ length: int(r, 4) }, () => value(r, depth + 1))
  if (k === 4) {
    // (holes and nil elements)
    const list: unknown[] = [value(r, depth + 1)]
    list[2] = value(r, depth + 1)
    return list
  }
  const obj: Record<string, unknown> = {}
  for (const key of ["a", "b", "c"]) if (r() < 0.6) obj[key] = value(r, depth + 1)
  return obj
}

function filterOf(r: Rng, depth = 0): Record<string, unknown> {
  const filter: Record<string, unknown> = {}
  for (let n = 1 + int(r, 2); n > 0; n--) {
    const key = pick(r, ["a", "b", "c"])
    const k = int(r, depth > 1 ? 4 : 7)
    if (k === 0) filter[key] = { eq: pick(r, LEAVES) }
    else if (k === 1) filter[key] = { in: Array.from({ length: int(r, 3) }, () => pick(r, LEAVES)) }
    else if (k === 2) filter[key] = { in: pick(r, LEAVES) }
    else if (k === 3) filter[key] = { ne: pick(r, LEAVES), eq: pick(r, ["x", 1, true]) }
    else if (k === 4) filter[key] = { elemMatch: filterOf(r, depth + 1) }
    else filter[key] = filterOf(r, depth + 1)
  }
  return filter
}

// ---- the reference: the former JS engine's filters --------------------------------------------

const OPERATORS = new Set(["eq", "ne", "in", "nin", "regex", "glob", "gt", "gte", "lt", "lte"])
const looseEq = (a: unknown, b: unknown) => (b === null ? a == null : a === b)
function toRegExp(value: unknown): RegExp {
  if (value instanceof RegExp) return value
  const str = String(value)
  const m = /^\/(.*)\/([gimsuyd]*)$/s.exec(str)
  return m ? new RegExp(m[1]!, m[2]!.replace("g", "")) : new RegExp(str)
}
function compileLeaf(ops: Record<string, any>): (v: any) => boolean {
  const tests: Array<(v: any) => boolean> = []
  const some = (test: (x: any) => boolean) => (v: any) =>
    Array.isArray(v) ? v.some(test) : test(v)
  for (const [op, fv] of Object.entries(ops)) {
    if (fv === undefined) continue
    switch (op) {
      case "eq":
        tests.push((v) =>
          Array.isArray(v)
            ? fv === null
              ? v.length === 0
              : v.some((x) => looseEq(x, fv))
            : looseEq(v, fv),
        )
        break
      case "ne":
        tests.push((v) =>
          Array.isArray(v)
            ? fv === null
              ? v.length > 0
              : !v.some((x) => looseEq(x, fv))
            : !looseEq(v, fv),
        )
        break
      case "in": {
        const list = ([] as unknown[]).concat(fv)
        const set = new Set(list)
        const hasNull = list.includes(null)
        tests.push((v) => {
          if (v == null) return hasNull
          if (Array.isArray(v)) return v.some((x) => set.has(x) || (hasNull && x == null))
          return set.has(v)
        })
        break
      }
      case "nin": {
        const list = ([] as unknown[]).concat(fv)
        const set = new Set(list)
        const hasNull = list.includes(null)
        tests.push((v) => {
          if (v == null) return !hasNull
          if (Array.isArray(v)) return v.every((x) => !set.has(x) && !(hasNull && x == null))
          return !set.has(v)
        })
        break
      }
      case "regex": {
        const re = toRegExp(fv)
        tests.push(some((x) => typeof x === "string" && re.test(x)))
        break
      }
      case "glob": {
        const isMatch = picomatch(String(fv))
        tests.push(some((x) => typeof x === "string" && isMatch(x)))
        break
      }
      case "gt":
        tests.push(some((x) => x != null && x > fv))
        break
      case "gte":
        tests.push(some((x) => x != null && x >= fv))
        break
      case "lt":
        tests.push(some((x) => x != null && x < fv))
        break
      case "lte":
        tests.push(some((x) => x != null && x <= fv))
        break
    }
  }
  return (v) => tests.every((test) => test(v))
}
const EMPTY = Object.freeze({})
function isOperatorObject(value: any): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((k) => OPERATORS.has(k))
}
/** `compileFilter` without a schema type (the fuzzed type declares no fields) */
function compileFilter(filter: Record<string, any> | undefined): (obj: any) => boolean {
  if (!filter || Object.keys(filter).length === 0) return () => true
  const preds: Array<(obj: any) => boolean> = []
  for (const [field, value] of Object.entries(filter)) {
    if (value === undefined || value === null) continue
    if (isOperatorObject(value)) {
      const leaf = compileLeaf(value)
      preds.push((obj) => leaf(obj?.[field]))
    } else if (value && typeof value === "object" && "elemMatch" in value) {
      const sub = compileFilter(value.elemMatch)
      preds.push((obj) => {
        const v = obj?.[field]
        if (v == null) return false
        return Array.isArray(v) ? v.some((e) => e != null && sub(e)) : sub(v)
      })
    } else if (value && typeof value === "object") {
      const sub = compileFilter(value)
      preds.push((obj) => {
        const v = obj?.[field]
        if (Array.isArray(v)) return v.length ? v.some((e) => sub(e ?? EMPTY)) : sub(EMPTY)
        return sub(v ?? EMPTY)
      })
    }
  }
  return (obj) => preds.every((p) => p(obj))
}

// ---- the engine -----------------------------------------------------------------------------

/** nodes of type F (no fields declared: filters work on the values alone) with these values */
async function store(values: Array<Record<string, unknown>>): Promise<string[]> {
  freshState()
  actionsFor("fuzz", "createSchemaCustomization").createTypes(
    `type F implements Node @dontInfer { _: Boolean }`,
  )
  const { createNode } = actionsFor("fuzz")
  const ids: string[] = []
  for (let i = 0; i < values.length; i++) {
    const id = `f${i}`
    ids.push(id)
    await createNode({
      id,
      parent: null,
      children: [],
      internal: { type: "F", contentDigest: createContentDigest(`${id}`) },
      ...values[i],
    })
  }
  await buildSchema()
  return ids
}

async function engineIds(filter: unknown, sort?: unknown): Promise<string[]> {
  const { entries } = await createGraphQLContext("/").nodeModel.findAll({
    type: "F",
    query: { filter, sort },
  })
  return entries.map((n: any) => n.id)
}

describe("filters", () => {
  it("match what the JS engine matched, through objects, lists and elemMatch", async () => {
    let matched = 0
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      const values = Array.from({ length: 30 }, () => {
        const v = value(r, 0)
        return v !== null && typeof v === "object" && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : { a: v }
      })
      const ids = await store(values)
      // (the values as the datastore gives them back: what the engine reads)
      const stored = ids.map((id) => getNode(id))
      for (let q = 0; q < 10; q++) {
        const filter = filterOf(r)
        const predicate = compileFilter(filter)
        const expected = ids.filter((_, k) => predicate(stored[k]))
        matched += expected.length
        expect(await engineIds(filter), JSON.stringify(filter)).toEqual(expected)
      }
    }
    expect(matched).toBeGreaterThan(500)
  })

  it("compare like JS: operators on strings, numbers and mixed values", async () => {
    const values = [
      { a: "b" },
      { a: "10" },
      { a: 9 },
      { a: "x" },
      { a: null },
      {},
      { a: ["a", 20] },
      { a: true },
      { a: "2020-01-02" },
      { a: new Date("2020-01-02") },
    ]
    const ids = await store(values)
    const stored = ids.map((id) => getNode(id))
    const filters = [
      { a: { gt: "a" } },
      { a: { gt: 9 } },
      { a: { lte: "10" } },
      { a: { gte: 0, lt: 15 } },
      { a: { regex: "/^[a-c]/" } },
      { a: { regex: "/X/i" } },
      { a: { glob: "20*" } },
      { a: { ne: null } },
      { a: { nin: ["b", 9, null] } },
      { a: { gt: "2020-01-01" } },
    ]
    for (const filter of filters) {
      const predicate = compileFilter(filter)
      expect(await engineIds(filter), JSON.stringify(filter)).toEqual(
        ids.filter((_, k) => predicate(stored[k])),
      )
    }
  })
})

/** the sort the query engine always had: `compareAscending`, ties by position */
function compareAscending(a: any, b: any): number {
  if (a === b) return 0
  const aNil = a === null || a === undefined || (typeof a === "number" && Number.isNaN(a))
  const bNil = b === null || b === undefined || (typeof b === "number" && Number.isNaN(b))
  if (aNil && bNil) return 0
  if (aNil) return 1
  if (bNil) return -1
  if (a instanceof Date) a = a.getTime()
  if (b instanceof Date) b = b.getTime()
  if (Array.isArray(a)) a = a[0]
  if (Array.isArray(b)) b = b[0]
  if (typeof a === "boolean") a = a ? 1 : 0
  if (typeof b === "boolean") b = b ? 1 : 0
  if (a > b) return 1
  if (a < b) return -1
  return 0
}
function referenceSort(views: unknown[], sorts: Array<{ path: string[]; order: "ASC" | "DESC" }>) {
  const keyed = views.map((view, k) => ({ k, keys: sorts.map((s) => getValueAt(view, s.path)) }))
  keyed.sort((a, b) => {
    for (let g = 0; g < sorts.length; g++) {
      const c = compareAscending(a.keys[g], b.keys[g])
      if (c !== 0) return c * (sorts[g]!.order === "DESC" ? -1 : 1)
    }
    return a.k - b.k
  })
  return keyed.map((e) => e.k)
}

const NUMBERS = [3, 1, 2, -0, 0, -5, 1.5, Infinity, -Infinity, true, false, [4], [true]]
const STRINGS = ["b", "a", "ab", "", "B", "é", "😀", "a\u0000", ["c"], ["a"]]
const NILS = [null, undefined, NaN]
const OTHERS = [new Date(5), new Date("x"), [new Date(1)], [], [null], [NaN], [[1]], { a: 1 }]

function sortValue(r: Rng, kinds: unknown[][]): unknown {
  return pick(r, pick(r, kinds))
}

const sortArg = (sorts: Array<{ path: string[]; order: "ASC" | "DESC" }>) =>
  sorts.map(({ path, order }) =>
    path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), order),
  )

describe("sorts", () => {
  it("give the order of compareAscending for numbers, strings, nil and mixed values", async () => {
    const shapes = [
      [NUMBERS],
      [STRINGS],
      [NUMBERS, NILS],
      [STRINGS, NILS],
      [NILS],
      [NUMBERS, STRINGS],
      [NUMBERS, STRINGS, NILS, OTHERS],
      [OTHERS, NUMBERS],
      [[new Date(3), new Date(1), new Date(3)], NILS],
    ]
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      const kindsA = pick(r, shapes)
      const kindsB = pick(r, shapes)
      const values = Array.from({ length: 1 + int(r, 40) }, () => ({
        a: sortValue(r, kindsA),
        n: { b: sortValue(r, kindsB) },
      }))
      const ids = await store(values)
      const stored = ids.map((id) => getNode(id))
      const sorts = [
        [{ path: ["a"], order: pick(r, ["ASC", "DESC"] as const) }],
        [
          { path: ["a"], order: pick(r, ["ASC", "DESC"] as const) },
          { path: ["n", "b"], order: pick(r, ["ASC", "DESC"] as const) },
        ],
      ]
      for (const sort of sorts)
        expect(await engineIds(undefined, sortArg(sort)), JSON.stringify(sort)).toEqual(
          referenceSort(stored, sort).map((k) => ids[k]),
        )
    }
  })

  it("keep ties in list order, nil last ascending and first descending", async () => {
    const ids = await store([{ a: 2 }, { a: null }, { a: 1 }, {}, { a: 2 }, { a: true }])
    const at = (ks: number[]) => ks.map((k) => ids[k])
    expect(await engineIds(undefined, { a: "ASC" })).toEqual(at([2, 5, 0, 4, 1, 3]))
    expect(await engineIds(undefined, { a: "DESC" })).toEqual(at([1, 3, 0, 4, 2, 5]))
  })
})
