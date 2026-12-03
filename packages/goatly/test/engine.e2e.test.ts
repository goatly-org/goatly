import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { readPartitionedQueryState } from "../src/node/build/partitioned-state"
import { removeSite } from "./e2e-helpers"

/**
 * The engine (@goatly/wasm) in builds: a site like examples/benchmark-api (its templates and
 * schema, nodes sourced locally with edge cases: missing and wrong-type links, empty and
 * duplicate tags, date-only dates, unicode, a date only dayjs reads) is built in query workers
 * (an engine per worker, on the persisted nodes) and in the main thread (on the live nodes):
 * the output and the recorded query state must be the same, and an incremental build after an
 * edit must give what a clean build of the edited site gives (the recorded dependencies found
 * every page the edit changes). With GOATLY_REFERENCE_BIN (another goatly's bin/goatly.js) the
 * site is also compared with what that goatly builds.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/goatly.js")
const example = path.resolve(pkgDir, "../../examples/benchmark-api")
const wasmFile = path.resolve(pkgDir, "../goatly-wasm/dist/goatly-engine.wasm")
const referenceBin = process.env.GOATLY_REFERENCE_BIN
const bunInstalled = spawnSync("bun", ["--version"]).status === 0
const POSTS = 300

const gatsbyNode = `export { createSchemaCustomization, createPages } from ${JSON.stringify(
  path.join(example, "gatsby-node.mjs"),
)}

const words = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor".split(" ")
const text = (seed, n) => Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 3) % words.length]).join(" ")

export const sourceNodes = ({ actions, createNodeId, createContentDigest }) => {
  const make = (type, id, data) =>
    actions.createNode({ ...data, id, parent: null, children: [], internal: { type, contentDigest: createContentDigest(data) } })
  const authorId = (a) => createNodeId("Author-" + a)
  const categoryId = (c) => createNodeId("Category-" + c)
  const postId = (i) => createNodeId("Post-" + i)
  const base = Date.UTC(2015, 0, 1)
  for (let a = 0; a < 20; a++)
    make("Author", authorId(a), {
      authorId: a,
      slug: "author-" + a,
      name: a === 3 ? 'Zoë "Z" \\\\ Ångström 😀' : "Author " + a,
      bio: text(a, 30),
      avatar: { url: "https://example.com/a/" + a + ".jpg", alt: "Author " + a, width: 64, height: 64 },
      updatedAt: new Date(base + a * 864e5).toISOString(),
    })
  for (let c = 0; c < 8; c++)
    make("Category", categoryId(c), {
      categoryId: c,
      slug: "category-" + c,
      name: "Category " + c,
      description: text(c + 3, 8),
      updatedAt: new Date(base).toISOString(),
    })
  for (let i = 0; i < ${POSTS}; i++) {
    let date = new Date(base + ((i * 7919) % ${POSTS}) * 36e5 * 7).toISOString()
    if (i % 29 === 5) date = date.slice(0, 10)
    // (not canonical: formatted with dayjs)
    if (i === 41) date = "2015-03-04 10:00:00"
    const tags = i % 53 === 7 ? [] : ["tag-" + (i % 9), "tag-" + ((i * 7) % 9)]
    if (i % 31 === 2) tags.push("tag-" + (i % 9))
    let author = authorId((i * 5) % 20)
    if (i % 43 === 1) author = undefined
    if (i % 47 === 2) author = authorId(999)
    if (i % 59 === 3) author = categoryId(1)
    const categories = [...new Set([i % 8, (i * 3 + 1) % 8])].map(categoryId)
    if (i % 37 === 4) categories.push(categoryId(42))
    const related = [1, 2, 3].map((o) => postId((i + o) % ${POSTS}))
    const edited = (process.env.EDIT_POST && Number(process.env.EDIT_POST) === i) || process.env.EDIT_ALL === "1"
    make("Post", postId(i), {
      postId: i,
      slug: "post-" + i,
      title: (edited ? "Edited " : "") + (i % 50 === 1 ? 'Post "' + i + '" \\\\ tab\\t ctrl\\u0001 é 😀' : "Post " + i),
      date,
      updatedAt: new Date(base + i * 1000).toISOString(),
      description: text(i + 5, 10),
      tags,
      excerpt: text(i + 3, 20),
      readingTime: 1 + (i % 7),
      body: i % 89 === 3 ? "short" : "<p>" + text(i, 200) + "</p>",
      author,
      categories,
      related,
      images: i % 23 === 0 ? null : [{ url: "https://example.com/p/" + i + ".jpg", alt: text(i, 3), width: 1200, height: 800 }],
      seo: { title: "Post " + i, description: text(i, 6), canonical: "https://example.com/posts/post-" + i + "/", noindex: i % 50 === 0 },
    })
  }
}
`

const sites: string[] = []
function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-engine-e2e-"))
  sites.push(dir)
  fs.symlinkSync(
    fs.realpathSync(path.join(pkgDir, "test/fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  fs.cpSync(path.join(example, "src"), path.join(dir, "src"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "engine-site", private: true, type: "module" }),
  )
  fs.writeFileSync(
    path.join(dir, "gatsby-config.mjs"),
    `export default { siteMetadata: { title: "Benchmark", siteUrl: "https://example.com" } }\n`,
  )
  fs.writeFileSync(path.join(dir, "gatsby-node.mjs"), gatsbyNode)
  return dir
}
afterAll(() => {
  for (const dir of sites) removeSite(dir)
})

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("GOATLY_")) delete env[key]
  delete env.NODE_OPTIONS
  return env
}

function build(
  dir: string,
  env: Record<string, string>,
  {
    clean = false,
    workers = true,
    bun = false,
    goatly = bin,
  }: { clean?: boolean; workers?: boolean; bun?: boolean; goatly?: string } = {},
) {
  if (!workers) env = { GOATLY_PARALLEL_QUERIES: "false", ...env }
  if (clean) {
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
  }
  const [command, ...args] = bun
    ? ["bun", "--bun", goatly, "build", "--verbose"]
    : [process.execPath, goatly, "build", "--verbose"]
  const r = spawnSync(command!, args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...cleanEnv(),
      CI: "1",
      // (query workers for every build, also for a few dirty pages – unless `workers` is false)
      GOATLY_PARALLEL_QUERY_THRESHOLD: "1",
      GOATLY_RENDER_WORKERS: "2",
      ...env,
    },
    maxBuffer: 64 * 1024 * 1024,
  })
  const out = `${r.stdout}${r.stderr}`
  expect(r.status, out).toBe(0)
  return out
}

/** every file of public/ (not assets/: chunk names may differ) → its content */
function publicFiles(dir: string): Map<string, string> {
  const root = path.join(dir, "public")
  const files = new Map<string, string>()
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, entry.name)
      const rel = path.relative(root, file)
      if (entry.isDirectory()) {
        if (rel !== "assets") walk(file)
      } else {
        // (the reference build is another goatly version: its generator tag says so)
        const text = fs.readFileSync(file, "utf8")
        files.set(rel, text.replace(/content="goatly [^"]*"/g, 'content="goatly"'))
      }
    }
  }
  walk(root)
  return files
}

function expectSameOutput(a: string, b: string) {
  const left = publicFiles(a)
  const right = publicFiles(b)
  expect([...left.keys()].sort()).toEqual([...right.keys()].sort())
  const differ = [...left.keys()].filter((f) => left.get(f) !== right.get(f))
  expect(differ).toEqual([])
}

/** the r/n/c of every page in the query state (what the next build classifies pages by) */
function queryState(dir: string) {
  const state = readPartitionedQueryState(path.join(dir, ".cache/data/query-state"))
  if (!state) throw new Error(`${dir}: no readable query state in .cache/data/query-state`)
  return Object.fromEntries(
    Object.entries(state.pages).map(([page, { r, n, c }]) => [page, { r, n, c }]),
  )
}

it("goatly-engine.wasm is built", () => {
  expect(fs.existsSync(wasmFile), `${wasmFile} is missing`).toBe(true)
})

describe("the engine in builds", () => {
  it("builds the same pages in query workers and in the main thread, incrementally too", () => {
    const workers = createSite()
    const main = createSite()
    // (the workers' engines read the nodes from the node store they share)
    expect(build(workers, {}, { clean: true })).toMatch(/shared node store \d+ MB/)
    build(main, {}, { clean: true, workers: false })
    expectSameOutput(workers, main)
    expect(queryState(workers)).toEqual(queryState(main))

    // a post changed: what a clean build of the edited site gives
    const fresh = createSite()
    build(fresh, { EDIT_POST: "7" }, { clean: true })
    const edit = build(workers, { EDIT_POST: "7" })
    expect(edit).toMatch(/run page queries/)
    expectSameOutput(workers, fresh)
    expect(queryState(workers)).toEqual(queryState(fresh))
    build(main, { EDIT_POST: "7" }, { workers: false })
    expectSameOutput(main, fresh)
    expect(queryState(main)).toEqual(queryState(fresh))

    // warm: nothing to query
    build(workers, { EDIT_POST: "7" })
    expectSameOutput(workers, fresh)

    // every post changed (the persist() before the query workers compacts the segment files)
    const all = createSite()
    build(all, { EDIT_ALL: "1" }, { clean: true, workers: false })
    build(workers, { EDIT_ALL: "1" })
    expectSameOutput(workers, all)
    expect(queryState(workers)).toEqual(queryState(all))
  }, 900_000)

  it.runIf(referenceBin)(
    "builds what the reference goatly builds",
    () => {
      const site = createSite()
      const reference = createSite()
      build(reference, {}, { clean: true, goatly: referenceBin })
      build(site, {}, { clean: true })
      expectSameOutput(site, reference)
      expect(queryState(site)).toEqual(queryState(reference))
      build(reference, { EDIT_POST: "7" }, { goatly: referenceBin })
      build(site, { EDIT_POST: "7" })
      expectSameOutput(site, reference)
      expect(queryState(site)).toEqual(queryState(reference))
    },
    900_000,
  )

  it.runIf(bunInstalled)(
    "builds the same pages with Bun, in query workers and in the main thread",
    () => {
      const workers = createSite()
      const main = createSite()
      expect(build(workers, {}, { clean: true, bun: true })).toMatch(/shared node store \d+ MB/)
      build(main, {}, { clean: true, workers: false, bun: true })
      expectSameOutput(workers, main)
      expect(queryState(workers)).toEqual(queryState(main))
    },
    600_000,
  )
})
