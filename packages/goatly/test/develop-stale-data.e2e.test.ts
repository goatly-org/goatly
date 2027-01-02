import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { freePort, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"
import { murmurhash } from "../src/node/utils/murmurhash"

/**
 * develop computes page data and static query results again only when their nodes, page or
 * query changed: a random sequence of node changes (created, changed, deleted, linked, children,
 * fields, new fields that change the schema), page changes (createPages) and file changes
 * (fragments, page and static queries), after each of which every page's data and every static
 * query's result develop serves is compared with the same query run afresh (/___graphql).
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()
const STEPS = 40

/** a deterministic random sequence (mulberry32) */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const LABEL_QUERY = `query Label($id: String!) {
  label(id: { eq: $id }) { title rank group fields { slug } author { name } childLabelNote { text } }
}`
const GROUP_QUERY = `query Group($group: String!) {
  allLabel(filter: { group: { eq: $group } }, sort: { id: ASC }) { nodes { id title author { name } } }
}`
const pageQueries: Record<string, string[]> = {
  count: [
    `query Count { allLabel { totalCount } allLabelNote(sort: { text: ASC }) { nodes { text } } }`,
    `query Count { allLabel { totalCount distinct(field: { group: SELECT }) } }`,
  ],
  authors: [`query Authors { allAuthor(sort: { id: ASC }) { nodes { id name } } }`],
  bits: [`query Bits { allLabel(sort: { id: ASC }) { nodes { id ...LabelBits } } }`],
}
const fragments = ["title", "title rank", "rank author { name }"]
const staticQueries = [
  `query Static { allAuthor { totalCount } label(id: { eq: "l1" }) { title } }`,
  `query Static { site { id } allLabel(filter: { rank: { gt: 2 } }, sort: { id: ASC }) { nodes { id } } }`,
]

const pageFile = (name: string, query: string) => `import { graphql } from "gatsby"
export default function Page() { return null }
export const query = graphql\`${query}\`
`
const fragmentFile = (selection: string) => `import { graphql } from "gatsby"
export const fragment = graphql\`fragment LabelBits on Label { ${selection} }\`
`
const staticFile = (query: string) => `import { graphql, useStaticQuery } from "gatsby"
export default function Static() { return useStaticQuery(graphql\`${query}\`) }
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "develop-stale-data-site",
    private: true,
    type: "module",
  }),
  "gatsby-config.js": `export default {}\n`,
  // the nodes change through /__op (as a source plugin's watcher changes them)
  "gatsby-node.js": `let api
const digest = (value) => JSON.stringify(value)
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes(\`
    type Author implements Node { name: String }
    type Label implements Node { title: String group: String rank: Int author: Author @link(from: "authorId") }
    type LabelNote implements Node { text: String }
  \`)
}
export const sourceNodes = (args) => {
  api = args
}
export const onCreateNode = ({ node, actions, createNodeId }) => {
  if (node.internal.type !== "Label") return
  actions.createNodeField({ node, name: "slug", value: node.title.toLowerCase() })
  const note = {
    id: createNodeId("note " + node.id),
    text: node.title + " note",
    parent: node.id,
    internal: { type: "LabelNote", contentDigest: digest(node.title) },
  }
  actions.createNode(note)
  actions.createParentChildLink({ parent: node, child: note })
}
export const createPages = async ({ graphql, actions }) => {
  const { data } = await graphql("{ allLabel { nodes { id group } } }")
  const groups = new Set()
  for (const { id, group } of data.allLabel.nodes) {
    groups.add(group)
    actions.createPage({ path: "/label/" + id + "/", component: process.cwd() + "/src/templates/label.js", context: { id } })
  }
  for (const group of groups)
    actions.createPage({ path: "/group/" + group + "/", component: process.cwd() + "/src/templates/group.js", context: { group } })
}
export const onCreateDevServer = ({ app }) => {
  app.post("/__op", async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const op = JSON.parse(Buffer.concat(chunks).toString())
    const { actions, getNode } = api
    if (op.type === "Label" || op.type === "Author") {
      const { type, ...fields } = op
      actions.createNode({ ...fields, internal: { type, contentDigest: digest(op) } })
    } else if (op.type === "delete") {
      const node = getNode(op.id)
      if (node) actions.deleteNode(node)
    }
    res.send("ok")
  })
}
`,
  "src/templates/label.js": pageFile("label", LABEL_QUERY),
  "src/templates/group.js": pageFile("group", GROUP_QUERY),
  "src/pages/count.js": pageFile("count", pageQueries.count![0]!),
  "src/pages/authors.js": pageFile("authors", pageQueries.authors![0]!),
  "src/pages/bits.js": pageFile("bits", pageQueries.bits![0]!),
  "src/components/bits.js": fragmentFile(fragments[0]!),
  "src/components/static.js": staticFile(staticQueries[0]!),
  "src/components/plain.js": `export default function Plain() { return null }\n`,
}

describe("e2e: develop serves no stale data", () => {
  let dir: string
  let child: ChildProcess | undefined
  let output = ""
  const url = (pathname: string) => `http://localhost:${PORT}${pathname}`
  const refreshes = () => output.split("refreshing data - ").length - 1
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  const graphql = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await fetch(url("/___graphql"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    })
    const body = await res.json()
    expect(body.errors).toBeUndefined()
    return body.data
  }
  /** requests the pages' data while the refresh runs: results computed meanwhile are checked too */
  async function requestPages(until: () => boolean) {
    while (!until()) {
      await Promise.all(
        [...labels.keys(), "count", "bits"].map((p) =>
          fetch(url(`/page-data/${labels.has(p) ? `label/${p}` : p}/page-data.json`)).then((r) =>
            r.arrayBuffer(),
          ),
        ),
      )
    }
  }
  const op = async (body: Record<string, unknown>) => {
    const before = refreshes()
    let done = false
    const requests = requestPages(() => done)
    const res = await fetch(url("/__op"), { method: "POST", body: JSON.stringify(body) })
    expect(await res.text()).toBe("ok")
    // the refresh it starts, and the ones that are queued after it
    for (let i = 0; i < 200 && refreshes() === before; i++) await sleep(25)
    let seen = refreshes()
    for (;;) {
      await sleep(400)
      if (refreshes() === seen) break
      seen = refreshes()
    }
    done = true
    await requests
  }

  // the site as the test changed it
  const labels = new Map<
    string,
    { title: string; group: string; rank: number; authorId?: string }
  >()
  const authors = new Map<string, string>()
  const current = { count: 0, fragment: 0, static: 0 }

  /** every page's data and every static query's result, against the same queries run afresh */
  async function check(step: string) {
    const pages: Array<[string, string, Record<string, unknown>]> = []
    const groups = new Set<string>()
    for (const [id, label] of labels) {
      pages.push([`/label/${id}/`, LABEL_QUERY, { id }])
      groups.add(label.group)
    }
    for (const group of groups) pages.push([`/group/${group}/`, GROUP_QUERY, { group }])
    pages.push(["/count/", pageQueries.count![current.count]!, {}])
    pages.push(["/authors/", pageQueries.authors![0]!, {}])
    pages.push([
      "/bits/",
      `${pageQueries.bits![0]}\nfragment LabelBits on Label { ${fragments[current.fragment]} }`,
      {},
    ])
    for (const [pagePath, query, variables] of pages) {
      const res = await fetch(url(`/page-data${pagePath}page-data.json`))
      expect(res.status, `${step}: ${pagePath}`).toBe(200)
      const served = (await res.json()).result.data
      expect(served, `${step}: ${pagePath}`).toEqual(
        await graphql(query, { ...variables, path: pagePath }),
      )
    }
    // pages of deleted labels and groups are gone
    for (const id of ["l1", "l2", "l3", "l4", "l5", "l6"].filter((i) => !labels.has(i))) {
      const res = await fetch(url(`/page-data/label/${id}/page-data.json`))
      expect(res.status, `${step}: /label/${id}/ is gone`).toBe(404)
    }
    const staticQuery = staticQueries[current.static]!
    const hash = String(murmurhash(staticQuery, 0))
    const served = await (await fetch(url(`/page-data/sq/d/${hash}.json`))).json()
    expect(served.data, `${step}: static query`).toEqual(await graphql(staticQuery))
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-develop-stale-data-"))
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
    child.stdout!.on("data", (d) => (output += String(d)))
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    if (dir) removeSite(dir)
  })

  it("after every change", async () => {
    const next = random(251)
    const pick = <T>(items: T[]) => items[Math.floor(next() * items.length)]!
    for (const id of ["a1", "a2"]) {
      authors.set(id, `Author ${id}`)
      await op({ type: "Author", id, name: `Author ${id}` })
    }
    for (const id of ["l1", "l2", "l3"]) {
      const label = { title: `T ${id}`, group: "g1", rank: 1, authorId: "a1" }
      labels.set(id, label)
      await op({ type: "Label", id, ...label })
    }
    await check("start")
    // every page's data is cached now: the changes below must reach it

    for (let step = 0; step < STEPS; step++) {
      const kind = pick(["label", "label", "label", "delete", "author", "file", "extra"])
      let description: string
      if (kind === "label" || (kind === "delete" && labels.size <= 1)) {
        const id = pick(["l1", "l2", "l3", "l4", "l5", "l6"])
        const label = {
          title: `T ${id} ${Math.floor(next() * 4)}`,
          group: pick(["g1", "g2", "g3"]),
          rank: Math.floor(next() * 5),
          authorId: pick(["a1", "a2", "a3", undefined]),
        }
        labels.set(id, label)
        await op({ type: "Label", id, ...label })
        description = `label ${id} ${JSON.stringify(label)}`
      } else if (kind === "delete") {
        const id = pick([...labels.keys()])
        labels.delete(id)
        await op({ type: "delete", id })
        description = `delete label ${id}`
      } else if (kind === "author") {
        const id = pick(["a1", "a2", "a3"])
        if (authors.has(id) && next() < 0.3) {
          authors.delete(id)
          await op({ type: "delete", id })
          description = `delete author ${id}`
        } else {
          const name = `Author ${id} ${Math.floor(next() * 4)}`
          authors.set(id, name)
          await op({ type: "Author", id, name })
          description = `author ${id} ${name}`
        }
      } else if (kind === "extra") {
        // a new field: the schema changes
        const id = pick([...labels.keys()])
        const label = { ...labels.get(id)!, [`extra${step}`]: step }
        labels.set(id, label)
        await op({ type: "Label", id, ...label })
        description = `label ${id} with a new field`
      } else {
        const file = pick(["count", "fragment", "static", "plain"])
        if (file === "count") {
          current.count = 1 - current.count
          fs.writeFileSync(
            path.join(dir, "src/pages/count.js"),
            pageFile("count", pageQueries.count![current.count]!),
          )
        } else if (file === "fragment") {
          current.fragment = (current.fragment + 1) % fragments.length
          fs.writeFileSync(
            path.join(dir, "src/components/bits.js"),
            fragmentFile(fragments[current.fragment]!),
          )
        } else if (file === "static") {
          current.static = 1 - current.static
          fs.writeFileSync(
            path.join(dir, "src/components/static.js"),
            staticFile(staticQueries[current.static]!),
          )
        } else fs.appendFileSync(path.join(dir, "src/components/plain.js"), "// edited\n")
        // (the watcher's delay: the page data waits for the files it reported)
        await sleep(500)
        description = `edit ${file}`
      }
      await check(`step ${step}: ${description}`)
    }
  })
})
