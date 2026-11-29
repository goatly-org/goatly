import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { getDataStore, getNode, getNodesByType } from "../src/node/datastore"
import { store, emitter } from "../src/node/redux"
import { apiRunnerNode, waitForCascade } from "../src/node/api-runner"
import { createContentDigest } from "../src/node/utils/content-digest"
import { reporter } from "../src/node/reporter"
import { DEV_STATEFUL_TRACE_ID, getActionsForApi } from "../src/node/actions"

const node = (id: string, type: string, data: Record<string, unknown> = {}) => ({
  id,
  parent: null,
  children: [],
  internal: { type, contentDigest: createContentDigest(data) },
  ...data,
})

describe("actions", () => {
  beforeEach(() => freshState())

  it("createNode sets owner, runs onCreateNode and touches unchanged nodes", async () => {
    const created: string[] = []
    freshState([
      {
        name: "transformer",
        module: { onCreateNode: ({ node }: any) => void created.push(node.id) },
      },
    ])
    const { createNode } = actionsFor("source")
    await createNode(node("a", "Thing", { x: 1 }))
    expect(getNode("a")!.internal.owner).toBe("source")
    expect(created).toEqual(["a"])
    await createNode(node("a", "Thing", { x: 1 }))
    expect(created).toEqual(["a"]) // unchanged -> TOUCH_NODE, no onCreateNode
    await createNode(node("a", "Thing", { x: 2 }))
    expect(created).toEqual(["a", "a"])
  })

  it("respects shouldOnCreateNode", async () => {
    const seen: string[] = []
    freshState([
      {
        name: "t",
        module: {
          shouldOnCreateNode: ({ node }: any) => node.internal.type === "Yes",
          onCreateNode: ({ node }: any) => void seen.push(node.id),
        },
      },
    ])
    const { createNode } = actionsFor("source")
    await createNode(node("1", "Yes"))
    await createNode(node("2", "No"))
    expect(seen).toEqual(["1"])
  })

  it("stores nodes with values that cannot be stored sanitized, and only touches unchanged ones", async () => {
    const { createNode } = actionsFor("source")
    const fn = () => 1
    await createNode({ ...node("n", "Thing", { x: 1 }), fn, nested: { fn, ok: true } })
    expect(getNode("n")).toMatchObject({ x: 1, nested: { ok: true } })
    expect(getNode("n")).not.toHaveProperty("fn")
    expect(getNode("n")!.nested).not.toHaveProperty("fn")
    // unchanged: touched without walking (or storing) the node
    store.getState().nodesTouched.clear()
    let reads = 0
    const again = node("n", "Thing", { x: 1 })
    Object.defineProperty(again, "expensive", { enumerable: true, get: () => (reads++, fn) })
    await createNode(again)
    expect(reads).toBe(0)
    expect(store.getState().nodesTouched.has("n")).toBe(true)
    expect(getNode("n")).not.toHaveProperty("expensive")
    // changed: sanitized
    await createNode({ ...node("n", "Thing", { x: 2 }), fn })
    expect(getNode("n")).toMatchObject({ x: 2 })
    expect(getNode("n")).not.toHaveProperty("fn")
  })

  it("validates the keys of internal", async () => {
    const { createNode } = actionsFor("source")
    const invalid = node("bad", "Thing")
    ;(invalid.internal as any).unknown = 1
    await createNode(invalid)
    expect(getNode("bad")).toBeUndefined()
    // only own keys count
    const inherited = node("ok", "Thing")
    inherited.internal = Object.assign(Object.create({ unknown: 1 }), inherited.internal)
    await createNode(inherited)
    expect(getNode("ok")?.internal.type).toBe("Thing")
  })

  it("prevents plugins from setting fields or owner and from owning other plugins' types", async () => {
    const { createNode } = actionsFor("a")
    expect(() => createNode({ ...node("x", "T"), fields: { a: 1 } })).toThrow(
      /reserved field "fields"/,
    )
    await createNode(node("t1", "Owned"))
    const other = actionsFor("b")
    expect(() => other.createNode(node("t2", "Owned"))).toThrow(/owned by another plugin/)
  })

  it("createNodeField, createParentChildLink and deleteNode (with descendants)", async () => {
    const { createNode, createNodeField, createParentChildLink, deleteNode } = actionsFor("p")
    await createNode(node("parent", "P"))
    await createNode({ ...node("child", "C"), parent: "parent" })
    createParentChildLink({ parent: getNode("parent")!, child: getNode("child")! })
    createNodeField({ node: getNode("child")!, name: "slug", value: "/x/" })
    expect(getNode("child")!.fields).toEqual({ slug: "/x/" })
    expect(getNode("parent")!.children).toEqual(["child"])
    const other = actionsFor("other", "onCreateNode")
    expect(() =>
      other.createNodeField({ node: getNode("child")!, name: "slug", value: "/y/" }),
    ).toThrow(/doesn't own/)
    deleteNode(getNode("parent"))
    expect(getNode("parent")).toBeUndefined()
    expect(getNode("child")).toBeUndefined()
  })

  it("createNodeField checks the owner of the stored node (older copies of lazy stores)", async () => {
    const { createNode, createNodeField } = actionsFor("p")
    await createNode(node("n", "N"))
    // e.g. a node deserialized before the field was added
    const copy = structuredClone(getNode("n")!)
    createNodeField({ node: getNode("n")!, name: "slug", value: "/x/" })
    const other = actionsFor("other", "onCreateNode")
    expect(() => other.createNodeField({ node: copy, name: "slug", value: "/y/" })).toThrow(
      /doesn't own/,
    )
    expect(getNode("n")!.fields).toEqual({ slug: "/x/" })
  })

  it("createPage applies trailing slashes, triggers onCreatePage and has a SitePage node when read", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-"))
    const component = path.join(dir, "page.tsx")
    fs.writeFileSync(component, "export default () => null")
    const pages: string[] = []
    freshState([
      { name: "watcher", module: { onCreatePage: ({ page }: any) => void pages.push(page.path) } },
    ])
    const events: string[] = []
    emitter.on("CREATE_PAGE", (a: any) => events.push(a.payload.path))
    const { createPage } = actionsFor("creator", "createPages")
    createPage({ path: "hello", component, context: { foo: 1 } })
    await waitForCascade()
    const page = store.getState().pages.get("/hello/")!
    expect(page.componentChunkName).toMatch(/^component---/)
    // (created once something reads SitePage nodes, see site-page-nodes.test.ts)
    expect(getDataStore().countNodes("SitePage")).toBe(0)
    expect(getNodesByType("SitePage").map((n) => n.path)).toEqual(["/hello/"])
    expect(pages).toEqual(["/hello/"])
    expect(events).toEqual(["/hello/"])
    expect(() => createPage({ path: "/x/", component, context: { path: "/other/" } })).toThrow()
  })

  it("shortens path segments too long for a file name, and deletePage finds the page", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-"))
    const component = path.join(dir, "page.tsx")
    fs.writeFileSync(component, "export default () => null")
    freshState()
    const warnings: string[] = []
    const warn = reporter.warn
    reporter.warn = (m: string) => void warnings.push(m)
    try {
      const { createPage, deletePage } = actionsFor("creator", "createPages")
      const long = "a".repeat(300)
      createPage({ path: `/blog/${long}/`, component, context: { n: 1 } })
      createPage({ path: `/app/${long}/`, matchPath: "/app/*", component })
      createPage({ path: `/ok/${"b".repeat(255)}/`, component })
      await waitForCascade()
      const truncated = `/blog/${"a".repeat(50)}${createContentDigest("a".repeat(250))}/`
      const pages = store.getState().pages
      expect(pages.get(truncated)!.matchPath).toBeUndefined()
      expect(pages.get(`/blog/${long}/`)).toBeUndefined()
      expect([...pages.values()].find((p) => p.path.startsWith("/app/"))!.matchPath).toBe("/app/*")
      expect(pages.get(`/ok/${"b".repeat(255)}/`)).toBeDefined()
      expect(warnings).toHaveLength(2)
      expect(warnings[0]).toBe(
        `Page path too long for a file name (segment of 300 ${
          // macOS and Windows file systems count UTF-16 code units, others bytes
          process.platform === "darwin" || process.platform === "win32" ? "characters" : "bytes"
        }, max. 255): "/blog/${long}/" is shortened to "${truncated}"`,
      )
      // (created again: the same page)
      createPage({ path: `/blog/${long}/`, component, context: { n: 2 } })
      expect(pages.size).toBe(3)
      expect(store.getState().pages.get(truncated)!.context).toEqual({ n: 2 })
      // deletePage with the original path, and with the shortened one
      deletePage({ path: `/blog/${long}/`, component })
      expect(store.getState().pages.has(truncated)).toBe(false)
      const app = [...store.getState().pages.values()].find((p) => p.path.startsWith("/app/"))!
      deletePage({ path: app.path, component })
      expect(store.getState().pages.size).toBe(1)
    } finally {
      reporter.warn = warn
    }
  })

  it("flags pages of createPagesStatefully runs, also develop's later ones", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-"))
    const component = path.join(dir, "page.tsx")
    fs.writeFileSync(component, "export default () => null")
    freshState()
    const create = (api: string, traceId: string, pagePath: string) =>
      getActionsForApi(api, { name: "creator" }, { traceId }).createPage({
        path: pagePath,
        component,
      })
    create("createPagesStatefully", "initial-createPagesStatefully", "/initial/")
    // develop runs the API again when page files are added or removed: its createPages refresh
    // deletes the unflagged pages createPages didn't create again
    create("createPagesStatefully", DEV_STATEFUL_TRACE_ID, "/added/")
    create("createPages", "dev-createPages", "/templated/")
    await waitForCascade()
    const flagged = (p: string) => store.getState().pages.get(p)!.isCreatedByStatefulCreatePages
    expect(flagged("/initial/")).toBe(true)
    expect(flagged("/added/")).toBe(true)
    expect(flagged("/templated/")).toBe(false)
  })

  it("supports callback style APIs and returns results", async () => {
    freshState([
      {
        name: "a",
        module: { resolvableExtensions: (_args: any, _o: any, cb: any) => cb(null, [".mdx"]) },
      },
      { name: "b", module: { resolvableExtensions: async () => [".md"] } },
    ])
    expect(await apiRunnerNode("resolvableExtensions")).toEqual([[".mdx"], [".md"]])
  })
})
