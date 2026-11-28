import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"

/**
 * The WASM data side of the query workers (LITTLE_GATSBY_WASM_DATA, src/node/wasm-data): a site
 * like examples/benchmark-api (its templates and schema, nodes sourced locally with edge cases:
 * missing and wrong-type links, empty and duplicate tags, date-only dates, unicode, one date only
 * dayjs reads) is built with the flag off, on, and in verify mode (both paths, compared page by
 * page). The output must be the same, and every page but those formatting that one date must run
 * in WASM (the others fall back to JS). Skipped without the module
 * (`pnpm --filter little-gatsby-wasm build:data`).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
const example = path.resolve(pkgDir, "../../examples/benchmark-api")
const wasmFile =
  process.env.LITTLE_GATSBY_WASM_DATA_FILE ||
  path.resolve(pkgDir, "../little-gatsby-wasm/dist/lg-data.wasm")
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
    // (not canonical: the pages formatting it fall back to JS, which formats it with dayjs)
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
    const edited = process.env.EDIT_POST && Number(process.env.EDIT_POST) === i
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-wasm-data-"))
  sites.push(dir)
  fs.symlinkSync(
    fs.realpathSync(path.join(pkgDir, "test/fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  fs.cpSync(path.join(example, "src"), path.join(dir, "src"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "wasm-data-site", private: true, type: "module" }),
  )
  fs.writeFileSync(
    path.join(dir, "gatsby-config.mjs"),
    `export default { siteMetadata: { title: "Benchmark", siteUrl: "https://example.com" } }\n`,
  )
  fs.writeFileSync(path.join(dir, "gatsby-node.mjs"), gatsbyNode)
  return dir
}
afterAll(() => {
  for (const dir of sites) fs.rmSync(dir, { recursive: true, force: true })
})

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("LITTLE_GATSBY_")) delete env[key]
  delete env.NODE_OPTIONS
  return env
}

function build(dir: string, env: Record<string, string>, { clean = false } = {}) {
  if (clean) {
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
  }
  const r = spawnSync(process.execPath, [bin, "build", "--verbose"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...cleanEnv(),
      CI: "1",
      // (query workers for every build, also for a few dirty pages; the store for any number)
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
      LITTLE_GATSBY_WASM_DATA_MIN: "0",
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
      } else files.set(rel, fs.readFileSync(file, "utf8"))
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
  const state = JSON.parse(
    fs.readFileSync(path.join(dir, ".cache/data/query-state.json"), "utf8"),
  ) as { pages: Record<string, { r: string; n: string[]; c: string[] }> }
  return Object.fromEntries(
    Object.entries(state.pages).map(([page, { r, n, c }]) => [page, { r, n, c }]),
  )
}

const wasmLine = (out: string) => /wasm-data: (\d+) pages in WASM[^\n]*?, (\d+) fallbacks/.exec(out)

describe.skipIf(!fs.existsSync(wasmFile))("LITTLE_GATSBY_WASM_DATA", () => {
  it("builds the same pages as the JS path, with every page in WASM", () => {
    const off = createSite()
    const on = createSite()
    build(off, {}, { clean: true })
    const verify = build(
      on,
      { LITTLE_GATSBY_WASM_DATA: "verify", LITTLE_GATSBY_WASM_DATA_STRICT: "1" },
      { clean: true },
    )
    expect(verify).toMatch(/wasm-data: \d+ pages in WASM.*, 0 mismatches/)
    expect(verify).toMatch(/fallbacks \(date: \d+\)/)
    expectSameOutput(on, off)

    // cold, with the flag on
    const cold = build(on, { LITTLE_GATSBY_WASM_DATA: "1" }, { clean: true })
    const line = wasmLine(cold)
    expect(line, cold).toBeTruthy()
    // (every page with a query: posts, list pages, tags, authors and categories)
    expect(Number(line![1])).toBeGreaterThan(POSTS + 20 + 8)
    // (post 41, the 3 posts that list it as related, its author's page)
    expect(Number(line![2])).toBe(5)
    expect(cold).not.toContain("trapped")
    expectSameOutput(on, off)
    expect(queryState(on)).toEqual(queryState(off))

    // a post changed: the dirty pages (by the recorded dependencies) run in WASM again
    build(off, { EDIT_POST: "7" })
    const edit = build(on, { LITTLE_GATSBY_WASM_DATA: "1", EDIT_POST: "7" })
    expect(Number(wasmLine(edit)?.[1]), edit).toBeGreaterThan(0)
    expectSameOutput(on, off)
    expect(queryState(on)).toEqual(queryState(off))

    // warm: nothing to query, the store is not built
    const warm = build(on, { LITTLE_GATSBY_WASM_DATA: "1", EDIT_POST: "7" })
    expect(warm).not.toMatch(/pages in WASM/)
    expectSameOutput(on, off)
  }, 600_000)
})
