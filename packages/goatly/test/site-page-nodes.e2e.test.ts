import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { pipeStdio, stopProcess, waitForOutput, removeSite } from "./e2e-helpers"
import { slash } from "../src/node/utils/paths"
import { readPartitionedQueryState } from "../src/node/build/partitioned-state"

/**
 * SitePage nodes created once something reads them (see src/node/site-page-nodes.ts), in real
 * builds with query workers. A small site whose reads of SitePage nodes are controlled by env vars
 * of the build, so one site serves every test:
 *   SP_READ=resolver   the menu pages' query field `pagePaths` calls nodeModel.findAll on SitePage
 *                      nodes (in query workers: their nodes don't have them on a cold build)
 *   SP_READ=postbuild  onPostBuild writes public/site-pages.json from getNodesByType("SitePage")
 *   SP_READ=bundling   onCreateBabelConfig calls getNodesByType("SitePage") (it runs while the main
 *                      thread persists the nodes for the query workers)
 *   SP_CONTEXT=<i>     /p<i>/ gets another page context (its SitePage node changes)
 * Each test builds the site in a sequence of builds (cold, warm, edited) with lazy SitePage nodes,
 * then again with GOATLY_LAZY_SITE_PAGE_NODES=false (created by createPage, as before), and
 * expects the same files and the same number of page queries after every build. The develop tests
 * compare develop sessions the same way: the schema, `allSitePage`, and pages added and removed
 * while the server runs.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const POSTS = 24
const MENUS = 4
const PAGES = POSTS + MENUS

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "site-page-nodes-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "SitePage nodes" }, trailingSlash: "always" }\n`,
  "gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
const read = (what) => (process.env.SP_READ ?? "").split(",").includes(what)
export const sourceNodes = ({ actions, createContentDigest }) => {
  for (let n = 1; n <= ${POSTS}; n++) {
    const data = { n, title: "Post " + n }
    actions.createNode({ id: "item-" + n, ...data, internal: { type: "Item", contentDigest: createContentDigest(data) } })
  }
}
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { pagePaths: [String] }")
}
export const createResolvers = ({ createResolvers }) => {
  createResolvers({
    Query: {
      pagePaths: {
        type: "[String]",
        async resolve(_source, _args, context) {
          if (!read("resolver")) return []
          const { entries } = await context.nodeModel.findAll({ type: "SitePage" })
          return [...entries].map((node) => node.path).sort()
        },
      },
    },
  })
}
export const createPages = ({ actions }) => {
  for (let n = 1; n <= ${POSTS}; n++)
    actions.createPage({
      path: "/p" + n + "/",
      component: path.resolve("src/templates/post.jsx"),
      context: { n, ...(String(n) === process.env.SP_CONTEXT ? { edited: true } : {}) },
    })
  for (let m = 1; m <= ${MENUS}; m++)
    actions.createPage({ path: "/m" + m + "/", component: path.resolve("src/templates/menu.jsx"), context: { m } })
}
export const onCreateBabelConfig = ({ getNodesByType }) => {
  if (read("bundling")) getNodesByType("SitePage")
}
export const onPostBuild = ({ getNodesByType }) => {
  if (read("postbuild"))
    fs.writeFileSync("public/site-pages.json", JSON.stringify(getNodesByType("SitePage").map((node) => node.path).sort()))
}
`,
  "src/templates/post.jsx": `import { graphql } from "gatsby"
export default function Post({ data, pageContext }) {
  return <h1>{data.item.title}{pageContext.edited ? " (edited)" : ""}</h1>
}
export const query = graphql\`
  query Post($n: Int) { item(n: { eq: $n }) { title } }
\`
`,
  "src/templates/menu.jsx": `import { graphql } from "gatsby"
export default function Menu({ data, pageContext }) {
  return (
    <main>
      <h1>Menu {pageContext.m}</h1>
      <ul>{data.pagePaths.map((p) => <li key={p}>{p}</li>)}</ul>
    </main>
  )
}
export const query = graphql\`
  query Menu { pagePaths }
\`
`,
}

/** a page whose page query selects SitePage nodes (found when the query is compiled) */
const sitemapPage = `import { graphql } from "gatsby"
export default function Sitemap({ data }) {
  return <ul>{data.allSitePage.nodes.map((n) => <li key={n.path}>{n.path}</li>)}</ul>
}
export const query = graphql\`
  query Sitemap { allSitePage(sort: { path: ASC }) { nodes { path } } }
\`
`

const sites: string[] = []
function createSite(extra: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-site-page-nodes-"))
  sites.push(dir)
  fs.symlinkSync(
    fs.realpathSync(path.join(pkgDir, "test/fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries({ ...files, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}
afterAll(() => {
  for (const dir of sites) removeSite(dir)
})

/** env of the test run without settings that would change the build path */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (key.startsWith("GOATLY_") || key.startsWith("SP_")) delete env[key]
  delete env.NODE_OPTIONS
  return env
}

// query workers (and their HTML) even for this small site, two of them on any machine
const QUERY_WORKERS = {
  GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
  GOATLY_RENDER_WORKERS: "2",
}
const EAGER = { GOATLY_LAZY_SITE_PAGE_NODES: "false" }

interface Build {
  out: string
  /** page queries that ran (in query workers and in the main thread) */
  queries: number
  /** the files in public/ (path → content) */
  files: Record<string, string>
  /** nodes restored from the cache (verbose output) */
  restored?: number
}

function build(dir: string, env: Record<string, string>, { clean = false } = {}): Build {
  if (clean) {
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
  }
  const r = spawnSync(process.execPath, [bin, "build", "--verbose"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...cleanEnv(), CI: "1", ...env },
    maxBuffer: 64 * 1024 * 1024,
  })
  // eslint-disable-next-line no-control-regex -- ANSI color codes
  const out = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "")
  expect(r.status, out).toBe(0)
  let queries = 0
  for (const m of out.matchAll(/run page queries and build static HTML - .* (\d+) queries/g))
    queries += Number(m[1])
  for (const m of out.matchAll(/run page queries - [\d.]+s[^\n]* - (\d+)\/\d+/g))
    queries += Number(m[1])
  const restored = /Restored (\d+) nodes from cache/.exec(out)?.[1]
  return {
    out,
    queries,
    files: readTree(path.join(dir, "public")),
    restored: restored === undefined ? undefined : Number(restored),
  }
}

function readTree(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    files[slash(path.relative(root, file))] = fs.readFileSync(file, "utf8")
  }
  return files
}

/**
 * Builds the steps with lazy SitePage nodes, then as before (each sequence from a clean cache):
 * every step writes the same files and runs as many page queries. Returns both sequences.
 */
function compareWithEager(dir: string, steps: Array<Record<string, string>>) {
  const run = (mode: Record<string, string>) =>
    steps.map((env, i) => build(dir, { ...env, ...mode }, { clean: i === 0 }))
  const lazy = run({})
  const eager = run(EAGER)
  for (let i = 0; i < steps.length; i++) {
    expect(Object.keys(lazy[i]!.files).length, `build ${i + 1}`).toBeGreaterThan(PAGES * 2)
    expect(lazy[i]!.files, `files of build ${i + 1}`).toEqual(eager[i]!.files)
    expect(lazy[i]!.queries, `page queries of build ${i + 1}`).toBe(eager[i]!.queries)
  }
  return { lazy, eager }
}

const record = (dir: string) =>
  JSON.parse(fs.readFileSync(path.join(dir, ".cache/data/site-page-nodes.json"), "utf8"))
const menuPaths = (b: Build) => [...b.files["m1/index.html"]!.matchAll(/<li>([^<]*)<\/li>/g)]
const LEFT_TO_WORKERS =
  /Building \d+ page\(s\) again in query workers: their queries read SitePage nodes/
const LEFT_TO_MAIN = /Building \d+ page\(s\) in the main thread: their queries read SitePage nodes/

describe("SitePage nodes in builds", () => {
  it("are not created when nothing reads them", () => {
    const dir = createSite()
    const { lazy, eager } = compareWithEager(dir, [
      QUERY_WORKERS,
      QUERY_WORKERS,
      { ...QUERY_WORKERS, SP_CONTEXT: "3" },
    ])
    expect(lazy.map((b) => b.queries)).toEqual([PAGES, 0, 1])
    for (const b of lazy) expect(b.out).not.toMatch(/SitePage nodes are read/)
    expect(record(dir)).toEqual({ version: 1, wanted: false })
    // none were stored
    expect(lazy[1]!.restored).toBe(eager[1]!.restored! - PAGES)
  })

  it("read by a resolver in query workers: their pages are built again in workers, warm builds create them up front", () => {
    const dir = createSite()
    const read = { ...QUERY_WORKERS, SP_READ: "resolver" }
    const { lazy } = compareWithEager(dir, [read, read, { ...read, SP_CONTEXT: "3" }])
    const [cold, warm, edited] = lazy as [Build, Build, Build]
    expect(cold.out).toMatch(LEFT_TO_WORKERS)
    expect(cold.out).toMatch(/\d+ again with SitePage nodes/)
    expect(menuPaths(cold)).toHaveLength(PAGES)
    // the next builds have them from the start
    for (const b of [warm, edited]) {
      expect(b.out).toMatch(/SitePage nodes are created up front: the previous build read them/)
      expect(b.out).not.toMatch(LEFT_TO_WORKERS)
    }
    // the changed SitePage node: its page and the menus (they depend on SitePage nodes)
    expect(lazy.map((b) => b.queries)).toEqual([PAGES, 0, 1 + MENUS])
    expect(record(dir)).toEqual({ version: 1, wanted: true })
  })

  it("read by a resolver in query workers: a few pages are built in the main thread", () => {
    const dir = createSite()
    // (query workers for 20+ queries: the menu pages, and those whose queries ran meanwhile, are
    // fewer)
    const { lazy } = compareWithEager(dir, [
      { ...QUERY_WORKERS, SP_READ: "resolver", GOATLY_PARALLEL_QUERY_THRESHOLD: "20" },
    ])
    expect(lazy[0]!.out).toMatch(LEFT_TO_MAIN)
    // (the pages left to the main thread are counted there)
    const left = Number(/(\d+) left to the main thread/.exec(lazy[0]!.out)![1])
    // the menu pages and the few whose queries ran beside one of theirs – not the posts a worker
    // got after its first post's query had run beside a menu page's (the first worker's first
    // pages are one of every page query: their queries run one at a time)
    expect(left).toBeLessThan(PAGES / 2)
    expect(lazy[0]!.out).toMatch(
      new RegExp(`run page queries and build static HTML - .* - ${PAGES - left}/${PAGES - left} `),
    )
    expect(lazy[0]!.out).toMatch(new RegExp(`run page queries - [\\d.]+s - ${left}/${left} `))
    expect(menuPaths(lazy[0]!)).toHaveLength(PAGES)
  })

  it("read while the nodes are persisted for query workers (bundling): the workers don't get them", () => {
    const dir = createSite()
    // onCreateBabelConfig runs while the main thread persists the nodes for the query workers: the
    // nodes it creates are not in theirs, so the menu pages' resolver must not trust them
    const { lazy } = compareWithEager(dir, [{ ...QUERY_WORKERS, SP_READ: "bundling,resolver" }])
    expect(lazy[0]!.out).toMatch(/SitePage nodes are read/)
    expect(menuPaths(lazy[0]!)).toHaveLength(PAGES)
  })

  it("selected by a page query: created when the query is compiled, before query workers start", () => {
    const dir = createSite({ "src/pages/sitemap.jsx": sitemapPage })
    const { lazy } = compareWithEager(dir, [QUERY_WORKERS])
    expect(lazy[0]!.out).toMatch(/SitePage nodes are read \(the page query of .*sitemap\.jsx\)/)
    expect(lazy[0]!.out).not.toMatch(LEFT_TO_WORKERS)
    expect(lazy[0]!.out).not.toMatch(LEFT_TO_MAIN)
    expect(lazy[0]!.files["sitemap/index.html"]).toContain("<li>/p1/</li>")
  })

  it("read in onPostBuild, then not, then again: the same files and queries as before", () => {
    const dir = createSite()
    const postBuild = { ...QUERY_WORKERS, SP_READ: "postbuild" }
    const { lazy, eager } = compareWithEager(dir, [
      postBuild,
      // (created up front, not read)
      QUERY_WORKERS,
      // (not created; the stored ones are deleted)
      QUERY_WORKERS,
      postBuild,
    ])
    const [cold, upFront, deleted, again] = lazy as [Build, Build, Build, Build]
    expect(JSON.parse(cold.files["site-pages.json"]!)).toHaveLength(PAGES)
    expect(cold.out).toMatch(/Created the SitePage nodes of 28 pages/)
    expect(upFront.out).toMatch(/SitePage nodes are created up front: the previous build read them/)
    expect(deleted.out).toMatch(/Deleted 28 SitePage nodes: the previous build did not read them/)
    expect(again.restored).toBe(eager[3]!.restored! - PAGES)
    expect(again.out).toMatch(/Created the SitePage nodes of 28 pages/)
    expect(lazy.map((b) => b.queries)).toEqual([PAGES, 0, 0, 0])
    // the nodes created after the node digests were taken (onPostBuild) are added to them: the
    // next build trusts them (it doesn't compare every node)
    const state = readPartitionedQueryState(path.join(dir, ".cache/data/query-state"))!
    expect(state.generation).toEqual(expect.any(String))
    expect(state.nodes["SitePage /p1/"]).toBeDefined()
    expect(fs.readFileSync(path.join(dir, ".cache/data/nodes-generation"), "utf8")).toBe(
      state.generation,
    )
    expect(record(dir)).toEqual({ version: 1, wanted: true })
  })
})

/** a free TCP port for a develop server */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

/** a running `develop` (verbose) of the site in `dir` */
async function develop(dir: string, env: Record<string, string> = {}) {
  const port = await freePort()
  const child = spawn(process.execPath, [bin, "develop", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: dir,
    stdio: pipeStdio,
    env: { ...cleanEnv(), GOATLY_VERBOSE: "1", ...env },
  })
  let out = ""
  child.stdout!.on("data", (d) => (out += String(d)))
  child.stderr!.on("data", (d) => (out += String(d)))
  await waitForOutput(child, "/___graphql", "dev server")
  const url = (pathname: string) => `http://127.0.0.1:${port}${pathname}`
  const graphql = async (query: string) => {
    const res = await fetch(url("/___graphql"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    })
    const body = await res.json()
    expect(body.errors, JSON.stringify(body.errors)).toBeUndefined()
    return body.data
  }
  return {
    // eslint-disable-next-line no-control-regex -- ANSI color codes
    output: () => out.replace(/\x1b\[[0-9;]*m/g, ""),
    graphql,
    page: async (pathname: string) => (await fetch(url(pathname))).text(),
    /** runs `query` until `done` holds for its result (develop refreshes pages asynchronously) */
    async waitFor(query: string, done: (data: any) => boolean) {
      const until = Date.now() + 30_000
      for (;;) {
        const data = await graphql(query)
        if (done(data)) return data
        if (Date.now() > until)
          throw new Error(`timed out waiting for ${query}: ${JSON.stringify(data)}\n${out}`)
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    },
    /** stops it like Ctrl+C: it persists its nodes and the SitePage record */
    stop: () => stopProcess(child),
  }
}

/** what GraphiQL asks for (its schema explorer and autocompletion) */
const INTROSPECTION = `{
  __type(name: "SitePage") { fields { name } }
  __schema { queryType { fields { name } } }
}`
const ALL_SITE_PAGES = `{
  allSitePage(sort: { path: ASC }) {
    totalCount
    nodes { path matchPath componentChunkName pageContext pluginCreator { name } }
  }
}`
const NODES_READ = /SitePage nodes are read/
const NODES_CREATED = /Created the SitePage nodes of \d+ pages/
const UP_FRONT = /SitePage nodes are created up front/
const restoredNodes = (output: string) =>
  Number(/Restored (\d+) nodes from cache/.exec(output)?.[1])

describe("SitePage nodes in develop", () => {
  const index = {
    "src/pages/index.jsx": "export default function Index() { return <h1>Home</h1> }\n",
  }
  const added = "src/pages/added.jsx"
  const hasAdded = (data: any) =>
    data.allSitePage.nodes.some((node: { path: string }) => node.path === "/added/")

  /** GraphiQL's introspection, a page, allSitePage, then a page added and removed */
  async function session(dir: string, env: Record<string, string> = {}) {
    const dev = await develop(dir, env)
    try {
      const schema = await dev.graphql(INTROSPECTION)
      await dev.page("/p1/")
      const outputBeforeQuery = dev.output()
      const before = await dev.graphql(ALL_SITE_PAGES)
      fs.writeFileSync(
        path.join(dir, added),
        "export default function Added() { return <h1>Added</h1> }\n",
      )
      const withPage = await dev.waitFor(ALL_SITE_PAGES, hasAdded)
      fs.rmSync(path.join(dir, added))
      const withoutPage = await dev.waitFor(ALL_SITE_PAGES, (data) => !hasAdded(data))
      return { schema, outputBeforeQuery, before, withPage, withoutPage, output: dev.output() }
    } finally {
      fs.rmSync(path.join(dir, added), { force: true })
      await dev.stop()
    }
  }

  it("keep the SitePage type in the schema; a query creates them; pages added and removed while it runs get and lose theirs", async () => {
    const dir = createSite(index)
    const lazy = await session(dir)
    // GraphiQL's introspection and a page request read no SitePage nodes; allSitePage creates them
    // before it is answered
    expect(lazy.outputBeforeQuery).not.toMatch(NODES_READ)
    expect(lazy.outputBeforeQuery).not.toMatch(NODES_CREATED)
    expect(lazy.output).toMatch(NODES_CREATED)
    expect(lazy.schema.__type.fields.map((f: { name: string }) => f.name)).toEqual(
      expect.arrayContaining(["path", "component", "matchPath", "pageContext", "pluginCreator"]),
    )
    expect(lazy.schema.__schema.queryType.fields.map((f: { name: string }) => f.name)).toEqual(
      expect.arrayContaining(["sitePage", "allSitePage"]),
    )
    expect(lazy.before.allSitePage.nodes.map((n: { path: string }) => n.path)).toEqual(
      expect.arrayContaining(["/", "/p1/", "/m1/"]),
    )
    expect(lazy.withPage.allSitePage.totalCount).toBe(lazy.before.allSitePage.totalCount + 1)
    expect(record(dir)).toEqual({ version: 1, wanted: true })

    // the same as with SitePage nodes created by createPage
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    const eager = await session(dir, EAGER)
    expect(eager.outputBeforeQuery).not.toMatch(NODES_CREATED)
    expect(lazy.schema).toEqual(eager.schema)
    expect(lazy.before).toEqual(eager.before)
    expect(lazy.withPage).toEqual(eager.withPage)
    expect(lazy.withoutPage).toEqual(eager.withoutPage)
  }, 120_000)

  it("not read in a session: none are stored, the next session is lazy too", async () => {
    /** a session that only introspects the schema and requests a page */
    const browse = async (dir: string, env: Record<string, string> = {}) => {
      const dev = await develop(dir, env)
      try {
        await dev.graphql(INTROSPECTION)
        await dev.page("/p1/")
        return dev.output()
      } finally {
        await dev.stop()
      }
    }
    const dir = createSite(index)
    const eagerDir = createSite(index)
    expect(await browse(dir)).not.toMatch(NODES_READ)
    expect(record(dir)).toEqual({ version: 1, wanted: false })
    await browse(eagerDir, EAGER)

    // the next session restores no SitePage nodes (one per page fewer than with createPage) and
    // creates them only when something reads them
    const eagerAgain = await develop(eagerDir, EAGER)
    let pages: number
    let eagerRestored: number
    try {
      eagerRestored = restoredNodes(eagerAgain.output())
      pages = (await eagerAgain.graphql("{ allSitePage { totalCount } }")).allSitePage.totalCount
    } finally {
      await eagerAgain.stop()
    }
    const again = await develop(dir)
    try {
      expect(again.output()).not.toMatch(UP_FRONT)
      expect(eagerRestored - restoredNodes(again.output())).toBe(pages)
      expect(pages).toBeGreaterThan(PAGES)
      expect((await again.graphql("{ allSitePage { totalCount } }")).allSitePage.totalCount).toBe(
        pages,
      )
      expect(again.output()).toMatch(NODES_CREATED)
    } finally {
      await again.stop()
    }
    // that session read them: the next one creates them up front
    expect(record(dir)).toEqual({ version: 1, wanted: true })
    const third = await develop(dir)
    try {
      expect(third.output()).toMatch(UP_FRONT)
    } finally {
      await third.stop()
    }
  }, 120_000)
})
