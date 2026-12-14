import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { stopProcess, waitForOutput, removeSite, freePort } from "./e2e-helpers"

/**
 * POST /__refresh in develop runs createSchemaCustomization again (on a cleared customization)
 * before sourcing, like Gatsby's data reload: e.g. a source plugin declaring types from a remote
 * content model that changed.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "develop-refresh-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "Refresh" } }\n`,
  // the type definitions come from types.graphql (the "remote content model"), the nodes from
  // books.json; the calls are counted in calls.json
  "gatsby-node.mjs": `import fs from "node:fs"
const count = (api) => {
  const calls = fs.existsSync("calls.json") ? JSON.parse(fs.readFileSync("calls.json", "utf8")) : {}
  calls[api] = (calls[api] ?? 0) + 1
  fs.writeFileSync("calls.json", JSON.stringify(calls))
  return calls[api]
}
// a slow remote content model (only when slow.json says so, on a refresh): the hook says that it
// started (<step>.started) and waits until the test lets it go on (<step>.go)
const slow = async (step) => {
  if (!fs.existsSync("slow.json")) return
  fs.writeFileSync(step + ".started", "")
  for (const end = Date.now() + 60_000; !fs.existsSync(step + ".go"); ) {
    if (Date.now() > end) throw new Error(step + ": the test did not go on")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
export const createSchemaCustomization = async ({ actions }) => {
  if (count("createSchemaCustomization") > 1) await slow("customization")
  actions.createTypes(fs.readFileSync("types.graphql", "utf8"))
  actions.createResolverContext({ greeting: "hi" })
}
export const sourceNodes = async ({ actions, createNodeId, createContentDigest }) => {
  const n = count("sourceNodes")
  for (const book of JSON.parse(fs.readFileSync("books.json", "utf8")))
    actions.createNode({ ...book, id: createNodeId(book.title), internal: { type: "Book", contentDigest: createContentDigest(book) } })
  // (deprecated, but plugins do it: e.g. a third-party schema added after fetching it)
  if (n > 1) await slow("sourcing")
  actions.createTypes("type Extra { x: Int } type Query { extra: Extra }")
}
export const createResolvers = ({ createResolvers }) => {
  createResolvers({ Query: { greeting: { type: "String", resolve: (_s, _a, context) => context.greeting ?? null } } })
}
`,
  "types.graphql": `type Book implements Node @dontInfer { title: String! }
type Legacy { gone: Boolean }
type Query { legacy: Legacy }
`,
  "books.json": JSON.stringify([{ title: "Dune", rating: 5 }]),
}

describe("e2e: /__refresh runs createSchemaCustomization again", () => {
  let dir: string
  let child: ChildProcess | undefined
  const graphql = async (query: string) => {
    const res = await fetch(`http://localhost:${PORT}/___graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    })
    return res.json()
  }
  const typeFields = async (name: string) => {
    const { data } = await graphql(`{ __type(name: "${name}") { fields { name } } }`)
    return data.__type ? data.__type.fields.map((f: { name: string }) => f.name).sort() : null
  }
  const calls = () => JSON.parse(fs.readFileSync(path.join(dir, "calls.json"), "utf8"))

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-develop-refresh-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files))
      fs.writeFileSync(path.join(dir, file), content)
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, ENABLE_GATSBY_REFRESH_ENDPOINT: "true" },
    })
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    if (dir) removeSite(dir)
  })

  it("applies changed type definitions, also when no node changed", async () => {
    expect(await typeFields("Book")).toEqual(["children", "id", "internal", "parent", "title"])
    expect(await typeFields("Legacy")).toEqual(["gone"])
    expect(calls()).toEqual({ createSchemaCustomization: 1, sourceNodes: 1 })

    // the content model changed: Book gets `rating`, Legacy is gone (books.json is the same)
    fs.writeFileSync(
      path.join(dir, "types.graphql"),
      `type Book implements Node @dontInfer { title: String! rating: Int }\n`,
    )
    const refresh = await fetch(`http://localhost:${PORT}/__refresh`, { method: "POST" })
    expect(refresh.status).toBe(200)
    // customization again before sourcing (Gatsby's order), each once
    expect(calls()).toEqual({ createSchemaCustomization: 2, sourceNodes: 2 })
    await expect
      .poll(() => typeFields("Book"), { timeout: 15_000 })
      .toEqual(["children", "id", "internal", "parent", "rating", "title"])
    // the earlier definitions were cleared, not added to
    expect(await typeFields("Legacy")).toBeNull()
    const { data } = await graphql(`
      {
        allBook {
          nodes {
            title
            rating
          }
        }
      }
    `)
    expect(data.allBook.nodes).toEqual([{ title: "Dune", rating: 5 }])
  })

  it("keeps serving the current schema and resolver context while it reloads", async () => {
    const steps = ["customization", "sourcing"]
    const started = (step: string) =>
      expect
        .poll(() => fs.existsSync(path.join(dir, `${step}.started`)), {
          message: `the slow ${step} hook started`,
          timeout: 60_000,
        })
        .toBe(true)
    const go = (step: string) => fs.writeFileSync(path.join(dir, `${step}.go`), "")
    const probe = () =>
      graphql(`
        {
          greeting
          extra {
            x
          }
          __type(name: "Extra") {
            name
          }
        }
      `)
    const served = { greeting: "hi", extra: null, __type: { name: "Extra" } }
    expect((await probe()).data).toEqual(served)
    // a changed node (a schema rebuild is due) and a slow createSchemaCustomization and sourceNodes
    fs.writeFileSync(path.join(dir, "books.json"), JSON.stringify([{ title: "Dune", rating: 4 }]))
    fs.writeFileSync(path.join(dir, "slow.json"), "{}")
    const refresh = fetch(`http://localhost:${PORT}/__refresh`, { method: "POST" })
    try {
      // while createSchemaCustomization runs (the customization is cleared): the context the
      // schema was built with
      await started("customization")
      expect((await probe()).data).toEqual(served)
      go("customization")
      // while sourceNodes runs (a node changed, Extra is not declared again yet): no schema is
      // built from the half-filled customization
      await started("sourcing")
      expect((await probe()).data).toEqual(served)
    } finally {
      // (also when a check failed: the refresh must end)
      for (const step of steps) go(step)
      expect((await refresh).status).toBe(200)
      fs.rmSync(path.join(dir, "slow.json"))
      for (const step of steps)
        for (const file of [`${step}.started`, `${step}.go`])
          fs.rmSync(path.join(dir, file), { force: true })
    }
    await expect
      .poll(
        async () =>
          (
            await graphql(`
              {
                allBook {
                  nodes {
                    rating
                  }
                }
              }
            `)
          ).data.allBook.nodes,
        {
          timeout: 15_000,
        },
      )
      .toEqual([{ rating: 4 }])
    expect((await probe()).data).toEqual(served)
  })
})
