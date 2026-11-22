import { describe, expect, test } from "vitest"
import { nodeHref, nodesHref, parseHash, searchHref } from "../src/client/router"

const IDS = [
  "plain",
  "a/b#c?d=e&f",
  "100% sure",
  "~home",
  " spaced  out ",
  "quote\"'`<>",
  "ünïcödé 名前 🙂",
  "",
]

describe("node ids in hash routes", () => {
  test.each(IDS)("round trip %j", (id) => {
    const href = nodeHref(id)
    expect(href).toMatch(/^#\/node\/[A-Za-z0-9\-_.!~*'()%]*$/)
    expect(parseHash(href)).toEqual({ name: "node", id })
  })

  test("a lone surrogate does not throw", () => {
    expect(parseHash(nodeHref("post-\uD83D"))).toEqual({ name: "node", id: "post-�" })
  })

  test("malformed segments are unknown pages", () => {
    expect(parseHash("#/node/%E0%A4%A")).toEqual({ name: "unknown", hash: "#/node/%E0%A4%A" })
  })
})

describe("searchHref", () => {
  test("keeps the current route's params, resets the page", () => {
    const hash = nodesHref({ type: "B", status: "pending", offset: 200, limit: 50 })
    expect(parseHash(searchHref(hash, "foo")!)).toEqual({
      name: "nodes",
      type: "B",
      q: "foo",
      status: "pending",
      offset: 0,
      limit: 50,
    })
  })

  test("clears the search", () => {
    expect(searchHref(nodesHref({ type: "A", q: "x" }), "")).toBe(nodesHref({ type: "A" }))
  })

  test("null outside the Nodes list", () => {
    expect(searchHref("#/", "foo")).toBeNull()
    expect(searchHref(nodeHref("x"), "foo")).toBeNull()
  })
})
