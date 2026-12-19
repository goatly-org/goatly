import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { getNode } from "../src/node/datastore"
import { store } from "../src/node/redux"
import { reporter } from "../src/node/reporter"
import { buildSchema, getSchema, schemaFingerprint } from "../src/node/schema"
import { compileFiles, forgetQueryFiles } from "../src/node/query/compile"
import { ALL_TYPES, QueryDependencies } from "../src/node/query/dependencies"
import { NodeChangeTracker } from "../src/node/develop/node-change-tracker"

/**
 * develop's refresh: queries are compiled again from the changed files only, validated again only
 * when their fragments or the schema changed, and only the query results whose node dependencies
 * changed are computed again.
 */

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-query-results-")))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

beforeEach(() => {
  freshState()
  // (the errors of the queries)
  vi.spyOn(reporter, "panicOnBuild").mockImplementation((() => {}) as any)
})
afterEach(() => vi.restoreAllMocks())

const createPost = (id: string, fields: Record<string, unknown> = {}, type = "Post") =>
  actionsFor("src").createNode({
    id,
    ...fields,
    parent: null,
    children: [],
    internal: { type, contentDigest: JSON.stringify(fields) + type },
  })

let siteCount = 0
function site(files: Record<string, string>) {
  const dir = path.join(root, `site-${siteCount++}`)
  const paths: Record<string, string> = {}
  for (const [name, code] of Object.entries(files)) {
    paths[name] = path.join(dir, "src", name)
    fs.mkdirSync(path.dirname(paths[name]), { recursive: true })
    fs.writeFileSync(paths[name], code)
  }
  store.dispatch({ type: "SET_PROGRAM", payload: { directory: dir } } as any)
  return paths
}

const staticQuery = (selection: string) => `import { graphql, useStaticQuery } from "gatsby"
export default function List() {
  return useStaticQuery(graphql\`query List { allPost { nodes { ${selection} } } }\`)
}
`
const fragment = (selection: string) => `import { graphql } from "gatsby"
export const fragment = graphql\`fragment PostFields on Post { ${selection} }\`
`
const messages = (result: { problems: { message: string }[] }) =>
  result.problems.map((p) => p.message)

describe("compiling the queries again", () => {
  it("reads the changed files again, and validates the queries that use a changed fragment", async () => {
    await createPost("a", { title: "A" })
    await buildSchema()
    const files = site({
      "list.js": staticQuery("...PostFields"),
      "fields.js": fragment("title"),
    })
    const all = Object.values(files)
    const first = await compileFiles(all, [])
    expect(first.errors).toBe(0)
    expect([...first.staticQueries.values()][0]!.query).toContain("title")

    fs.writeFileSync(files["fields.js"]!, fragment("title nope"))
    const broken = await compileFiles(all, [])
    expect(messages(broken)).toEqual([`Cannot query field "nope" on type "Post".`])
    // (the error is in the fragment's file, and breaks the query of the other)
    expect(broken.problems[0]).toMatchObject({
      file: files["fields.js"],
      queryFile: files["list.js"],
    })
    // the errors are reported again while the files stay the same
    expect(messages(await compileFiles(all, []))).toEqual(messages(broken))

    fs.writeFileSync(files["fields.js"]!, fragment("id title"))
    const fixed = await compileFiles(all, [])
    expect(fixed.errors).toBe(0)
    expect([...fixed.staticQueries.values()][0]!.query).toMatch(/id\s+title/)
  })

  it("validates the queries again when the schema's types changed", async () => {
    await createPost("a", { title: "A" })
    await buildSchema()
    const files = Object.values(site({ "list.js": staticQuery("title rating") }))
    const before = schemaFingerprint(getSchema())
    expect(messages(await compileFiles(files, []))).toEqual([
      `Cannot query field "rating" on type "Post".`,
    ])
    // the same types: the same fingerprint, for a schema built again
    await buildSchema()
    expect(schemaFingerprint(getSchema())).toBe(before)
    await createPost("b", { title: "B", rating: 5 })
    await buildSchema()
    expect(schemaFingerprint(getSchema())).not.toBe(before)
    expect((await compileFiles(files, [])).errors).toBe(0)
  })

  it("forgets deleted files", async () => {
    await createPost("a", { title: "A" })
    await buildSchema()
    const files = site({
      "list.js": staticQuery("...PostFields"),
      "fields.js": fragment("title"),
    })
    expect((await compileFiles(Object.values(files), [])).errors).toBe(0)
    fs.rmSync(files["fields.js"]!)
    const result = await compileFiles(Object.values(files), [])
    expect(messages(result)).toEqual([`Unknown fragment "PostFields".`])
  })

  it("reads a file again once it is forgotten, also when its stat is the same", async () => {
    await createPost("a", { title: "A", rating: 1 })
    await buildSchema()
    const { "list.js": file } = site({ "list.js": staticQuery("title") })
    const first = await compileFiles([file!], [])
    // an edit that keeps the stat (e.g. a file system with coarse timestamps)
    const stat = fs.statSync(file!)
    fs.writeFileSync(file!, staticQuery("rating"))
    const statSync = fs.statSync
    vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, ...rest: any[]) =>
      p === file ? stat : (statSync as any)(p, ...rest)) as typeof fs.statSync)
    const cached = await compileFiles([file!], [])
    expect([...cached.staticQueries.keys()]).toEqual([...first.staticQueries.keys()])
    // (develop's watcher saw the change)
    forgetQueryFiles([file!])
    const again = await compileFiles([file!], [])
    expect([...again.staticQueries.values()][0]!.query).toContain("rating")
  })
})

describe("NodeChangeTracker", () => {
  const deps = (nodes: string[], connections: string[] = []) => {
    const d = new QueryDependencies()
    for (const id of nodes) d.addNode(id)
    for (const type of connections) d.addConnection(type)
    return d
  }

  it("finds the results whose nodes or node types changed", async () => {
    await createPost("a", { title: "A" })
    await createPost("x", { name: "X" }, "Author")
    const tracker = new NodeChangeTracker()
    // (changes made before it was created are not changes since)
    let isStale = tracker.takeChanges()
    expect(isStale(deps(["a"], ["Post", ALL_TYPES]))).toBe(false)

    await createPost("b", { title: "B" })
    isStale = tracker.takeChanges()
    expect(isStale(deps(["a"]))).toBe(false)
    expect(isStale(deps(["b"]))).toBe(true)
    expect(isStale(deps([], ["Post"]))).toBe(true)
    expect(isStale(deps(["a", "x"], ["Author"]))).toBe(false)
    expect(isStale(deps([], [ALL_TYPES]))).toBe(true)
    // only the changes since the last call
    expect(tracker.takeChanges()(deps(["b"], ["Post", ALL_TYPES]))).toBe(false)

    // a node created again with the same content is not a change
    await createPost("b", { title: "B" })
    expect(tracker.takeChanges()(deps(["b"], ["Post"]))).toBe(false)
  })

  it("finds the results of the type of a deleted or retyped node", async () => {
    await createPost("a", { title: "A" })
    await createPost("x", { name: "X" }, "Author")
    const tracker = new NodeChangeTracker()
    actionsFor("src").deleteNode(getNode("a")!)
    let isStale = tracker.takeChanges()
    expect(isStale(deps([], ["Post"]))).toBe(true)
    expect(isStale(deps(["a"]))).toBe(true)
    expect(isStale(deps([], ["Author"]))).toBe(false)

    await createPost("x", { name: "X" }, "Post")
    isStale = tracker.takeChanges()
    expect(isStale(deps([], ["Author"]))).toBe(true)
  })
})
