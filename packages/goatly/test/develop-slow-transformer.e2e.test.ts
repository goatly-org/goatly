import type { ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createSite, freePort, removeSite, startDevelop, stopProcess } from "./e2e-helpers"

/**
 * A node that a source plugin's watcher creates in develop loses its child nodes until its
 * transformer (onCreateNode) has created them again. develop waits for the transformer, however
 * long it takes, before it runs createPages and the page queries with the change.
 */

const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "develop-slow-transformer-site",
    private: true,
    type: "module",
  }),
  "gatsby-config.js": `export default {}\n`,
  // /__title changes the node with the actions of sourceNodes, as a source plugin's watcher does
  "gatsby-node.js": `let api
let runsWithoutNote = 0
const internal = (type, title) => ({ type, contentDigest: title })
const createLabel = (title) =>
  api.actions.createNode({ id: "label", title, internal: internal("Label", title) })
export const sourceNodes = (args) => {
  api = args
  createLabel("one")
}
export const onCreateNode = async ({ node, actions }) => {
  if (node.internal.type !== "Label") return
  await new Promise((resolve) => setTimeout(resolve, 300))
  const note = { id: "note", text: node.title + " note", parent: node.id, internal: internal("Note", node.title) }
  actions.createNode(note)
  actions.createParentChildLink({ parent: node, child: note })
}
export const createPages = async ({ graphql }) => {
  const { data } = await graphql("{ allNote { totalCount } }")
  if (data?.allNote.totalCount !== 1) runsWithoutNote++
}
export const onCreateDevServer = ({ app }) => {
  app.post("/__title/:title", (req, res) => {
    createLabel(req.params.title)
    res.end()
  })
  app.get("/__runs-without-note", (_req, res) => res.end(String(runsWithoutNote)))
}
`,
  "src/pages/index.js": `import { graphql } from "gatsby"
export default function Index({ data }) {
  return data.note.text
}
export const query = graphql\`
  {
    note {
      text
    }
  }
\`
`,
}

describe("e2e: develop with a slow transformer", () => {
  let dir: string
  let child: ChildProcess | undefined
  const url = (pathname: string) => `http://localhost:${PORT}${pathname}`

  beforeAll(async () => {
    dir = createSite("develop-slow-transformer", { files })
    child = await startDevelop(dir, { port: PORT })
  })
  afterAll(async () => {
    await stopProcess(child)
    if (dir) removeSite(dir)
  })

  it("runs createPages and the page queries after the transformer", async () => {
    const note = async () => {
      const pageData = await (await fetch(url("/page-data/index/page-data.json"))).json()
      return pageData.result.data?.note?.text
    }
    expect(await note()).toBe("one note")
    expect((await fetch(url("/__title/two"), { method: "POST" })).status).toBe(200)
    await expect.poll(note, { timeout: 20_000 }).toBe("two note")
    expect(await (await fetch(url("/__runs-without-note"))).text()).toBe("0")
  })
})
