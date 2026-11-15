import { describe, expect, it } from "vitest"
import {
  compileFilter,
  fieldSelectorToPath,
  getValueAt,
  normalizeSort,
} from "../src/node/schema/query-engine"

const nodes = [
  {
    id: "1",
    title: "Alpha",
    n: 1,
    tags: ["a", "b"],
    meta: { draft: false },
    list: [{ k: "x" }, { k: "y" }],
  },
  { id: "2", title: "Beta", n: 5, tags: ["c"], meta: { draft: true }, list: [{ k: "z" }] },
  { id: "3", title: "Gamma", n: 10, tags: [], meta: {}, list: [] },
]
const run = (filter: any) => nodes.filter(compileFilter(filter)).map((n) => n.id)

describe("filters", () => {
  it("supports all Gatsby operators", () => {
    expect(run({ title: { eq: "Beta" } })).toEqual(["2"])
    expect(run({ title: { ne: "Beta" } })).toEqual(["1", "3"])
    expect(run({ n: { gt: 1, lte: 10 } })).toEqual(["2", "3"])
    expect(run({ n: { in: [1, 10] } })).toEqual(["1", "3"])
    expect(run({ n: { nin: [1, 10] } })).toEqual(["2"])
    expect(run({ title: { regex: "/^(a|g)/i" } })).toEqual(["1", "3"])
    expect(run({ title: { glob: "*ta" } })).toEqual(["2"])
  })
  it("matches array fields element-wise", () => {
    expect(run({ tags: { eq: "a" } })).toEqual(["1"])
    expect(run({ tags: { in: ["b", "c"] } })).toEqual(["1", "2"])
    expect(run({ tags: { nin: ["a"] } })).toEqual(["2", "3"])
  })
  it("handles nested objects, null checks and elemMatch", () => {
    expect(run({ meta: { draft: { eq: true } } })).toEqual(["2"])
    expect(run({ meta: { draft: { ne: true } } })).toEqual(["1", "3"])
    expect(run({ meta: { draft: { eq: null } } })).toEqual(["3"])
    expect(run({ list: { elemMatch: { k: { eq: "y" } } } })).toEqual(["1"])
  })
})

describe("sort & selectors", () => {
  it("normalizes Gatsby 5 and Gatsby 4 sort arguments", () => {
    expect(normalizeSort({ frontmatter: { date: "DESC" } })).toEqual([
      { path: ["frontmatter", "date"], order: "DESC" },
    ])
    expect(normalizeSort([{ a: "ASC" }, { b: { c: "DESC" } }])).toEqual([
      { path: ["a"], order: "ASC" },
      { path: ["b", "c"], order: "DESC" },
    ])
    expect(normalizeSort({ fields: ["frontmatter___date", "title"], order: ["DESC"] })).toEqual([
      { path: ["frontmatter", "date"], order: "DESC" },
      { path: ["title"], order: "DESC" },
    ])
  })
  it("converts field selectors", () => {
    expect(fieldSelectorToPath({ frontmatter: { tags: "SELECT" } })).toBe("frontmatter.tags")
    expect(fieldSelectorToPath("frontmatter___tags")).toBe("frontmatter.tags")
  })
  it("reads nested values through arrays", () => {
    expect(getValueAt(nodes[0], "list.k")).toEqual(["x", "y"])
  })
})
