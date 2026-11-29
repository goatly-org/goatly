import { describe, expect, it } from "vitest"
import { compileFilter, getValueAt, viewListQuery } from "../src/node/schema/query-engine"

/**
 * Filters and sorts over the views of a complete view set (the lazy path's materialized filter
 * and sort values): an index of the views gives a superset of a filter's matches, and sorting by
 * precomputed keys gives exactly the order of a sort with `compareAscending` – for random views,
 * filters and values of every kind.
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

describe("view indexes", () => {
  it("give a superset of the matches of filters through objects, lists and elemMatch", () => {
    let indexed = 0
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed)
      const views = Array.from({ length: 30 }, () => value(r, 0))
      // (missing views: never candidates)
      views[3] = undefined
      for (let q = 0; q < 10; q++) {
        const filter = filterOf(r)
        const { candidates, positions, scan } = viewListQuery(views, filter)
        const predicate = compileFilter(filter)
        const matches = views.flatMap((v, k) => (v !== undefined && predicate(v) ? [k] : []))
        expect(scan).toEqual(matches)
        expect(positions).toEqual(matches)
        if (candidates) {
          indexed++
          // ascending, each once
          expect(candidates).toEqual([...new Set(candidates)].sort((a, b) => a - b))
          for (const k of matches) expect(candidates).toContain(k)
        }
      }
    }
    expect(indexed).toBeGreaterThan(1000)
  })

  it("index non-null eq and in operands of primitive values only", () => {
    const views = [
      { a: { b: "x" } },
      { a: [{ b: "x" }, null] },
      { a: [] },
      { a: null },
      {},
      { a: { b: ["y", "x"] } },
      { a: [[{ b: "x" }]] },
    ]
    // (the values where the predicate reads them: not in a list in a list)
    expect(viewListQuery(views, { a: { b: { eq: "x" } } }).candidates).toEqual([0, 1, 5])
    expect(viewListQuery(views, { a: { b: { eq: "x" } } }).positions).toEqual([0, 1, 5])
    expect(viewListQuery(views, { a: { elemMatch: { b: { eq: "x" } } } }).positions).toEqual([
      0, 1, 5,
    ])
    expect(viewListQuery(views, { a: { b: { in: ["y", "z"] } } }).positions).toEqual([5])
    // null matches missing values: a scan
    for (const filter of [{ a: { b: { eq: null } } }, { a: { b: { in: ["x", null] } } }]) {
      const { candidates, positions } = viewListQuery(views, filter)
      expect(candidates).toBeUndefined()
      expect(positions).toEqual(views.flatMap((v, k) => (compileFilter(filter)(v) ? [k] : [])))
    }
    expect(viewListQuery(views, { a: { b: { eq: { x: 1 } } } }).candidates).toBeUndefined()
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
const OTHERS = [new Date(5), new Date("x"), [new Date(1)], [], [null], [NaN], [[1]], { a: 1 }, 2n]

function sortValue(r: Rng, kinds: unknown[][]): unknown {
  return pick(r, pick(r, kinds))
}

describe("sorts by precomputed keys", () => {
  it("give the order of compareAscending for numbers, strings, nil and mixed values", () => {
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
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed)
      const kindsA = pick(r, shapes)
      const kindsB = pick(r, shapes)
      const views = Array.from({ length: 1 + int(r, 60) }, () => ({
        a: sortValue(r, kindsA),
        n: { b: sortValue(r, kindsB) },
      }))
      const sorts = [
        [{ path: ["a"], order: pick(r, ["ASC", "DESC"] as const) }],
        [
          { path: ["a"], order: pick(r, ["ASC", "DESC"] as const) },
          { path: ["n", "b"], order: pick(r, ["ASC", "DESC"] as const) },
        ],
      ]
      for (const sort of sorts)
        expect(viewListQuery(views, undefined, sort).positions).toEqual(referenceSort(views, sort))
    }
  })

  it("keep ties in list order, nil last ascending and first descending", () => {
    const views = [{ a: 2 }, { a: null }, { a: 1 }, {}, { a: 2 }, { a: true }]
    expect(viewListQuery(views, undefined, [{ path: ["a"], order: "ASC" }]).positions).toEqual([
      2, 5, 0, 4, 1, 3,
    ])
    expect(viewListQuery(views, undefined, [{ path: ["a"], order: "DESC" }]).positions).toEqual([
      1, 3, 0, 4, 2, 5,
    ])
  })
})
