import { describe, expect, test } from "vitest"
import {
  decodeNodeId,
  encodeNodeId,
  nodeHref,
  nodesHref,
  parseHash,
  searchHref,
} from "../src/client/router"

const IDS = [
  "plain",
  "a/b#c?d=e&f",
  "100% sure",
  "~home",
  "~",
  "a~b",
  "%7E",
  " spaced  out ",
  "quote\"'`<>",
  "ünïcödé 名前 🙂",
  "",
  "post-\uD83D",
  "\uDE42-tail",
  "mid\uDC00dle\uD800",
  "~\uD83D",
  '"\uD83D"',
]

describe("node ids in hash routes", () => {
  test.each(IDS)("round trip %j", (id) => {
    const href = nodeHref(id)
    expect(href.startsWith("#/node/")).toBe(true)
    expect(parseHash(href)).toEqual({ name: "node", id })
    expect(decodeNodeId(encodeNodeId(id))).toBe(id)
  })

  test("segments are URL-safe", () => {
    for (const id of IDS) expect(encodeNodeId(id)).toMatch(/^[A-Za-z0-9\-_.!~*'()%]*$/)
  })

  test("well-formed ids are percent-encoded, a leading ~ escaped", () => {
    expect(encodeNodeId("a/b c")).toBe("a%2Fb%20c")
    expect(encodeNodeId("~x~")).toBe("%7Ex~")
    expect(parseHash("#/node/a%2Fb%20c")).toEqual({ name: "node", id: "a/b c" })
  })

  test("ids with lone surrogates do not throw", () => {
    expect(() => nodeHref("post-\uD83D")).not.toThrow()
    expect(encodeNodeId("post-\uD83D")).toBe(`~${encodeURIComponent('"post-\\ud83d"')}`)
  })

  test("malformed segments are unknown pages", () => {
    expect(decodeNodeId("%E0%A4%A")).toBeNull()
    expect(decodeNodeId("~%E0%A4%A")).toBeNull()
    expect(parseHash("#/node/%E0%A4%A")).toEqual({ name: "unknown", hash: "#/node/%E0%A4%A" })
  })
})

test("a ~ segment that is not a JSON string is a plain id", () => {
  expect(decodeNodeId("~not-json")).toBe("~not-json")
  expect(decodeNodeId("~42")).toBe("~42")
  expect(parseHash("#/node/~home%2Fx")).toEqual({ name: "node", id: "~home/x" })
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
