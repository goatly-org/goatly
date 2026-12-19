import { afterEach, describe, expect, it, vi } from "vitest"
import { registerBridge, type Bridge } from "../src/bridge"
import { GraphQLQueryError, graphql, graphqlResult } from "../src/data"
import { findEntries, goatlyLoader } from "../src/loader"

function fakeBridge(result: Awaited<ReturnType<Bridge["query"]>>) {
  const listeners = new Set<() => void | Promise<void>>()
  const bridge = {
    query: vi.fn(async () => result) as unknown as Bridge["query"],
    onDataUpdate(listener: () => void | Promise<void>) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  registerBridge(bridge)
  return { bridge, listeners }
}

afterEach(() => registerBridge(undefined))

describe("graphql() of @goatly/astro/data", () => {
  it("resolves to the query's data", async () => {
    const { bridge } = fakeBridge({ data: { site: { siteMetadata: { title: "T" } } } })
    const data = await graphql("{ site { siteMetadata { title } } }", { a: 1 })
    expect(data).toEqual({ site: { siteMetadata: { title: "T" } } })
    expect(bridge.query).toHaveBeenCalledWith("{ site { siteMetadata { title } } }", { a: 1 })
  })

  it("works as a tag for queries without variables", async () => {
    const { bridge } = fakeBridge({ data: { ok: true } })
    expect(
      await graphql`
        {
          ok
        }
      `,
    ).toEqual({ ok: true })
    // (the query as written; the formatter lays out the tag's GraphQL)
    const [query, variables] = (bridge.query as any).mock.calls[0]
    expect(query.replace(/\s+/g, " ").trim()).toBe("{ ok }")
    expect(variables).toBeUndefined()
    const value = 1
    // (not in its types: a query with placeholders is a mistake)
    await expect((graphql as any)`{ ok(id: ${value}) }`).rejects.toThrow(/placeholders/)
  })

  it("rejects with the GraphQL errors and the query", async () => {
    fakeBridge({
      errors: [{ message: 'Cannot query field "nope"', locations: [{ line: 2, column: 3 }] }],
    })
    const failed = graphql("{\n  nope\n}").catch((e) => e)
    const error = await failed
    expect(error).toBeInstanceOf(GraphQLQueryError)
    expect(error.message).toContain('Cannot query field "nope" (line 2, column 3)')
    expect(error.message).toContain("nope\n}")
    expect(error.errors).toHaveLength(1)
  })

  it("graphqlResult() resolves to { data, errors } like the helper of createPages", async () => {
    fakeBridge({ data: null, errors: [{ message: "boom" }] })
    expect(await graphqlResult("{ x }")).toEqual({ data: null, errors: [{ message: "boom" }] })
  })

  it("says what is missing without the integration", async () => {
    await expect(graphql("{ x }")).rejects.toThrow(/goatly\(\) integration of @goatly\/astro/)
  })
})

describe("goatlyLoader() of @goatly/astro/loader", () => {
  it("finds the entries of a connection or a list", () => {
    expect(findEntries({ allX: { nodes: [{ id: "1" }] } })).toEqual([{ id: "1" }])
    expect(findEntries({ allX: { edges: [{ node: { id: "1" } }] } })).toEqual([{ id: "1" }])
    expect(findEntries({ site: { title: "x" }, list: [{ id: "1" }] })).toEqual([{ id: "1" }])
    expect(findEntries({ site: { title: "x" } })).toBeUndefined()
    expect(findEntries(null)).toBeUndefined()
  })

  function context() {
    const entries = new Map<string, any>()
    return {
      entries,
      store: {
        get: (id: string) => entries.get(id),
        set: (entry: any) => entries.set(entry.id, entry),
        keys: () => [...entries.keys()],
        delete: (id: string) => entries.delete(id),
      },
      parseData: vi.fn(async ({ data }: any) => data),
      generateDigest: (data: unknown) => JSON.stringify(data).length.toString(),
      logger: { warn: vi.fn(), error: vi.fn() },
    }
  }

  it("fills the collection, with ids and rendered HTML, and follows the data", async () => {
    const posts = [
      { id: "a1", html: "<p>one</p>", fields: { slug: "one" } },
      { id: "a2", html: null, fields: { slug: "two" } },
    ]
    const { bridge, listeners } = fakeBridge({ data: { allPost: { nodes: posts } } })
    const loader = goatlyLoader<(typeof posts)[number]>({
      query: "{ allPost { nodes { id html fields { slug } } } }",
      id: (post) => post.fields.slug,
      html: "html",
    })
    const ctx = context()
    await loader.load(ctx as any)
    expect([...ctx.entries.keys()]).toEqual(["one", "two"])
    expect(ctx.entries.get("one")).toMatchObject({
      data: posts[0],
      rendered: { html: "<p>one</p>" },
    })
    expect(ctx.entries.get("two").rendered).toBeUndefined()

    // the data changed: an entry is gone, one is new, and the one that stayed is not validated again
    expect(ctx.parseData).toHaveBeenCalledTimes(2)
    const added = { id: "a3", html: "<p>three</p>", fields: { slug: "three" } }
    ;(bridge.query as any).mockResolvedValue({ data: { allPost: { nodes: [posts[1], added] } } })
    await Promise.all([...listeners].map((listener) => listener()))
    expect([...ctx.entries.keys()]).toEqual(["two", "three"])
    expect(ctx.parseData).toHaveBeenCalledTimes(3)
  })

  it("fails with the query's errors, and for results without entries or ids", async () => {
    fakeBridge({ errors: [{ message: "bad field" }] })
    await expect(goatlyLoader({ query: "{ x }" }).load(context() as any)).rejects.toThrow(
      /bad field/,
    )
    fakeBridge({ data: { site: { title: "x" } } })
    await expect(goatlyLoader({ query: "{ x }" }).load(context() as any)).rejects.toThrow(
      /no list of entries/,
    )
    fakeBridge({ data: { allX: { nodes: [{ title: "no id" }] } } })
    await expect(goatlyLoader({ query: "{ x }" }).load(context() as any)).rejects.toThrow(
      /has no id/,
    )
  })
})
