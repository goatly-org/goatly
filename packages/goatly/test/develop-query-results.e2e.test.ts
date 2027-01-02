import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { freePort, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * develop computes a page's data (and a static query's result) again only when it can have
 * changed: its page or query changed, a node its query read changed, or a node of a type it
 * queried as a whole (like Gatsby's page dependencies). All of them after a data reload
 * (/__refresh).
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()

const page = (id: string, extra = "") => `import { graphql } from "gatsby"
export default function Page() { return null }
export const query = graphql\`
  {
    runs(page: "${id}")
    label(id: { eq: "${id}" }) {
      title${extra}
    }
  }
\`
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "develop-query-results-site",
    private: true,
    type: "module",
  }),
  "gatsby-config.js": `export default {}\n`,
  // runs(page) counts the runs of each query (runCount reads the count); /__label changes a node
  // (as a source plugin's watcher does)
  "gatsby-node.js": `let nodeActions
const runs = {}
const label = (id, title) => ({ id, title, internal: { type: "Label", contentDigest: id + title } })
export const sourceNodes = ({ actions }) => {
  nodeActions = actions
  actions.createNode(label("a", "A"))
  actions.createNode(label("b", "B"))
}
export const createResolvers = ({ createResolvers }) => {
  createResolvers({
    Query: {
      runs: {
        type: "Int",
        args: { page: "String!" },
        resolve: (_source, { page }) => (runs[page] = (runs[page] ?? 0) + 1),
      },
      runCount: { type: "Int", args: { page: "String!" }, resolve: (_source, { page }) => runs[page] ?? 0 },
    },
  })
}
export const onCreateDevServer = ({ app }) => {
  app.get("/__label", (req, res) => {
    nodeActions.createNode(label(req.query.id, req.query.title))
    res.send("ok")
  })
}
`,
  "src/pages/a.js": page("a"),
  "src/pages/b.js": page("b"),
  "src/pages/all.js": `import { graphql } from "gatsby"
export default function All() { return null }
export const query = graphql\`
  {
    runs(page: "all")
    allLabel { nodes { title } }
  }
\`
`,
  "src/components/plain.js": `export default function Plain() { return null }\n`,
  "src/components/label-b.js": `import { graphql, useStaticQuery } from "gatsby"
export default function LabelB() {
  return useStaticQuery(graphql\`{ runs(page: "static") label(id: { eq: "b" }) { title } }\`).label.title
}
`,
}

describe("e2e: develop computes only the stale page data again", () => {
  let dir: string
  let child: ChildProcess | undefined
  const url = (pathname: string) => `http://localhost:${PORT}${pathname}`
  const pageData = async (name: string) =>
    (await (await fetch(url(`/page-data/${name}/page-data.json`))).json()).result.data
  /** the runs of each page's query, read from the page data, and of the static query */
  const runs = async () => ({
    a: (await pageData("a")).runs,
    b: (await pageData("b")).runs,
    all: (await pageData("all")).runs,
    static: (
      await (
        await fetch(url("/___graphql"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: `{ runCount(page: "static") }` }),
        })
      ).json()
    ).data.runCount,
  })

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-develop-query-results-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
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

  it("keeps the data of the pages that a change doesn't reach", async () => {
    expect(await runs()).toEqual({ a: 1, b: 1, all: 1, static: 1 })
    expect(await runs()).toEqual({ a: 1, b: 1, all: 1, static: 1 })

    // a node changed: the queries that read it and the page that read all labels
    expect(await (await fetch(url("/__label?id=b&title=B2"))).text()).toBe("ok")
    await expect.poll(async () => (await pageData("b")).label.title, { timeout: 15_000 }).toBe("B2")
    expect(await runs()).toEqual({ a: 1, b: 2, all: 2, static: 2 })
    expect((await pageData("all")).allLabel.nodes.map((n: any) => n.title)).toEqual(["A", "B2"])

    // another node changed: not the queries that read only the first
    expect(await (await fetch(url("/__label?id=a&title=A2"))).text()).toBe("ok")
    await expect.poll(async () => (await pageData("a")).label.title, { timeout: 15_000 }).toBe("A2")
    expect(await runs()).toEqual({ a: 2, b: 2, all: 3, static: 2 })

    // a source file without queries changed (no query runs again; edited with the next, as the
    // watcher takes them together: the page data shows that no other page ran) and a page's
    // query changed: that page
    fs.appendFileSync(path.join(dir, "src/components/plain.js"), "// edited\n")
    fs.writeFileSync(path.join(dir, "src/pages/a.js"), page("a", "\n      id"))
    await expect.poll(async () => (await pageData("a")).label.id, { timeout: 15_000 }).toBe("a")
    expect(await runs()).toEqual({ a: 3, b: 2, all: 3, static: 2 })

    // a data reload: all of them
    expect((await fetch(url("/__refresh"), { method: "POST" })).status).toBe(200)
    await expect.poll(async () => (await runs()).b, { timeout: 15_000 }).toBe(3)
    expect(await runs()).toEqual({ a: 4, b: 3, all: 4, static: 3 })
  })
})
