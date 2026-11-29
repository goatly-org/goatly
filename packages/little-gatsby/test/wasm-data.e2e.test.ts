import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { readPartitionedQueryState } from "../src/node/build/partitioned-state"
import { removeSite } from "./e2e-helpers"

/**
 * The WASM data side of the page queries (src/node/wasm-data, the default): a site like
 * examples/benchmark-api (its templates and schema, nodes sourced locally with edge cases:
 * missing and wrong-type links, empty and duplicate tags, date-only dates, unicode, one date only
 * dayjs reads) is built with WASM (the default), with `LITTLE_GATSBY_WASM_DATA=0` (JS only) and
 * in verify mode (both paths, compared page by page; strict: a difference fails the build) – in
 * query workers and in the main thread. The output and the recorded query state must be the
 * same, and every page but those formatting that one date must run in WASM (those fall back to
 * JS). Without lg-data.wasm (`pnpm --filter little-gatsby-wasm build`, needs Rust) it is skipped,
 * except in CI, where it fails.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
const example = path.resolve(pkgDir, "../../examples/benchmark-api")
const wasmFile =
  process.env.LITTLE_GATSBY_WASM_DATA_FILE ||
  path.resolve(pkgDir, "../little-gatsby-wasm/dist/lg-data.wasm")
const bunInstalled = spawnSync("bun", ["--version"]).status === 0
const ci = !!process.env.CI && process.env.CI !== "false" && process.env.CI !== "0"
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
function createSite(cacheLayout?: "partitioned"): string {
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
    `export default { siteMetadata: { title: "Benchmark", siteUrl: "https://example.com" }${cacheLayout ? `, cacheLayout: ${JSON.stringify(cacheLayout)}` : ""} }\n`,
  )
  fs.writeFileSync(path.join(dir, "gatsby-node.mjs"), gatsbyNode)
  return dir
}
afterAll(() => {
  for (const dir of sites) removeSite(dir)
})

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("LITTLE_GATSBY_")) delete env[key]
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
  }: { clean?: boolean; workers?: boolean; bun?: boolean } = {},
) {
  if (!workers) env = { LITTLE_GATSBY_PARALLEL_QUERIES: "false", ...env }
  if (clean) {
    fs.rmSync(path.join(dir, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(dir, "public"), { recursive: true, force: true })
  }
  const [command, ...args] = bun
    ? ["bun", "--bun", bin, "build", "--verbose"]
    : [process.execPath, bin, "build", "--verbose"]
  const r = spawnSync(command!, args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...cleanEnv(),
      CI: "1",
      // (query workers for every build, also for a few dirty pages – unless `workers` is false)
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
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
  // (the partitioned layout: a directory of partition files)
  const partitioned = path.join(dir, ".cache/data/query-state")
  const state = (
    fs.existsSync(partitioned)
      ? readPartitionedQueryState(partitioned)
      : JSON.parse(fs.readFileSync(path.join(dir, ".cache/data/query-state.json"), "utf8"))
  ) as { pages: Record<string, { r: string; n: string[]; c: string[] }> }
  return Object.fromEntries(
    Object.entries(state.pages).map(([page, { r, n, c }]) => [page, { r, n, c }]),
  )
}

/** the counts of the "wasm-data: N pages in WASM (where, …), M fallbacks" line */
function wasmLine(out: string, where: "query workers" | "main thread") {
  const m = new RegExp(
    `wasm-data: (\\d+) pages in WASM \\(${where}[^\\n]*?, (\\d+) fallbacks`,
  ).exec(out)
  return m ? { ok: Number(m[1]), fallbacks: Number(m[2]) } : undefined
}

// (every page with a query: posts, list pages, tags, authors and categories)
const ALL_QUERIED = POSTS + 20 + 8
// (post 41, the 3 posts that list it as related, its author's page)
const FALLBACKS = 5

it("lg-data.wasm is built in CI", () => {
  if (ci) expect(fs.existsSync(wasmFile), `${wasmFile} is missing`).toBe(true)
})

describe.skipIf(!fs.existsSync(wasmFile))("the WASM data side", () => {
  it("builds the same pages as the JS path, in query workers and in the main thread", () => {
    const js = createSite()
    const wasm = createSite()
    const jsOut = build(js, { LITTLE_GATSBY_WASM_DATA: "0" }, { clean: true })
    expect(jsOut).not.toMatch(/pages in WASM/)

    // verify (strict) in query workers: both paths, compared page by page
    const verify = build(
      wasm,
      { LITTLE_GATSBY_WASM_DATA: "verify", LITTLE_GATSBY_WASM_DATA_STRICT: "1" },
      { clean: true },
    )
    expect(verify).toMatch(/wasm-data: \d+ pages in WASM \(query workers.*, 0 mismatches/)
    expect(verify).toMatch(/fallbacks \(date: \d+\)/)
    expectSameOutput(wasm, js)

    // cold, the default: query workers
    const cold = build(wasm, {}, { clean: true })
    const line = wasmLine(cold, "query workers")
    expect(line, cold).toBeDefined()
    expect(line!.ok).toBeGreaterThan(ALL_QUERIED)
    expect(line!.fallbacks).toBe(FALLBACKS)
    expect(cold).not.toContain("trapped")
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))

    // a post changed: the dirty pages (by the recorded dependencies) run in the main thread
    build(js, { LITTLE_GATSBY_WASM_DATA: "0", EDIT_POST: "7" }, { workers: false })
    const edit = build(wasm, { EDIT_POST: "7" }, { workers: false })
    expect(wasmLine(edit, "main thread")?.ok, edit).toBeGreaterThan(0)
    expect(edit).not.toMatch(/query workers: \d/)
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))

    // warm: nothing to query, no store is built
    const warm = build(wasm, { EDIT_POST: "7" })
    expect(warm).not.toMatch(/pages in WASM|store of/)
    expectSameOutput(wasm, js)
  }, 600_000)

  it("runs every page query of a small build in the main thread", () => {
    const js = createSite()
    const wasm = createSite()
    build(js, { LITTLE_GATSBY_WASM_DATA: "0" }, { clean: true, workers: false })
    const verify = build(
      wasm,
      { LITTLE_GATSBY_WASM_DATA: "verify", LITTLE_GATSBY_WASM_DATA_STRICT: "1" },
      { clean: true, workers: false },
    )
    expect(verify).toMatch(/wasm-data: \d+ pages in WASM \(main thread.*, 0 mismatches/)
    expectSameOutput(wasm, js)
    const cold = build(wasm, {}, { clean: true, workers: false })
    expect(wasmLine(cold, "main thread"), cold).toEqual({
      ok: expect.any(Number),
      fallbacks: FALLBACKS,
    })
    expect(wasmLine(cold, "main thread")!.ok).toBeGreaterThan(ALL_QUERIED)
    expect(cold).not.toMatch(/query workers: \d/)
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))

    // without the module: a warning, and every page query in JS
    const missing = build(
      wasm,
      { LITTLE_GATSBY_WASM_DATA_FILE: path.join(wasm, "missing.wasm") },
      { clean: true, workers: false },
    )
    expect(missing).toMatch(/warn.*Page queries run in JS: .*missing\.wasm is missing/)
    expect(missing).not.toMatch(/pages in WASM/)
    expectSameOutput(wasm, js)
  }, 600_000)

  // the partitioned cache layout: the nodes are in segment files (a new one per run, compacted
  // ones deleted by persist()); the host reads them through descriptors opened with the image
  it("reads the segment files of the partitioned layout, also after a persist() compacted them", () => {
    const js = createSite("partitioned")
    const wasm = createSite("partitioned")
    const segmentFiles = (dir: string) =>
      fs.readdirSync(path.join(dir, ".cache/data/logfile")).filter((f) => f.startsWith("segment-"))
    const segmentsRead = (out: string, where: string) =>
      Number(
        new RegExp(`wasm-data: reading (\\d+) (?:segment files|file) \\([^)]*${where}\\)`).exec(
          out,
        )?.[1],
      )
    const jsOut = build(js, { LITTLE_GATSBY_WASM_DATA: "0" }, { clean: true })
    expect(jsOut).not.toMatch(/pages in WASM/)
    expect(segmentFiles(js).length).toBeGreaterThan(0)

    const strict = { LITTLE_GATSBY_WASM_DATA: "verify", LITTLE_GATSBY_WASM_DATA_STRICT: "1" }
    const verify = build(wasm, strict, { clean: true })
    expect(verify).toMatch(/wasm-data: \d+ pages in WASM \(query workers.*, 0 mismatches/)
    expect(verify).not.toMatch(/datastore has no image/)
    expectSameOutput(wasm, js)

    // cold, the default: query workers, then the main thread
    const cold = build(wasm, {}, { clean: true })
    expect(segmentsRead(cold, "query workers"), cold).toBeGreaterThan(0)
    expect(wasmLine(cold, "query workers")!.ok).toBeGreaterThan(ALL_QUERIED)
    expect(wasmLine(cold, "query workers")!.fallbacks).toBe(FALLBACKS)
    expect(cold).not.toContain("trapped")
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))
    const coldMain = build(wasm, {}, { clean: true, workers: false })
    expect(wasmLine(coldMain, "main thread")!.ok).toBeGreaterThan(ALL_QUERIED)
    expect(wasmLine(coldMain, "main thread")!.fallbacks).toBe(FALLBACKS)
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))

    // an edit adds a segment: the dirty pages in query workers (two segments), then another edit
    // in the main thread (three: the last one written by this build, not persisted yet)
    build(js, { LITTLE_GATSBY_WASM_DATA: "0", EDIT_POST: "7" })
    const before = segmentFiles(wasm)
    const edit = build(wasm, { ...strict, EDIT_POST: "7" })
    expect(segmentFiles(wasm).length).toBeGreaterThan(before.length)
    expect(segmentsRead(edit, "query workers"), edit).toBeGreaterThan(1)
    expect(edit).toMatch(/wasm-data: [1-9]\d* pages in WASM \(query workers.*, 0 mismatches/)
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))
    build(js, { LITTLE_GATSBY_WASM_DATA: "0", EDIT_POST: "8" }, { workers: false })
    const editMain = build(wasm, { EDIT_POST: "8" }, { workers: false })
    expect(segmentsRead(editMain, "main thread"), editMain).toBeGreaterThan(1)
    expect(wasmLine(editMain, "main thread")?.ok, editMain).toBeGreaterThan(0)
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))

    // every post changed: most of the earlier segments' bytes are superseded, the persist() before
    // the query workers compacts them and deletes their files
    build(js, { LITTLE_GATSBY_WASM_DATA: "0", EDIT_ALL: "1" })
    const earlier = segmentFiles(wasm)
    const all = build(wasm, { ...strict, EDIT_ALL: "1" })
    expect(earlier.filter((f) => !segmentFiles(wasm).includes(f)).length).toBeGreaterThan(0)
    expect(all).toMatch(/wasm-data: \d+ pages in WASM \(query workers.*, 0 mismatches/)
    expect(wasmLine(all, "query workers")!.ok).toBeGreaterThan(ALL_QUERIED)
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))
    const again = build(wasm, { EDIT_ALL: "1" }, { clean: false })
    expect(again).not.toMatch(/pages in WASM|store of/)

    // the main thread after such a compaction (a clean public/: every page queried there again)
    build(js, { LITTLE_GATSBY_WASM_DATA: "0" }, { workers: false })
    const back = build(wasm, strict, { workers: false })
    expect(back).toMatch(/wasm-data: \d+ pages in WASM \(main thread.*, 0 mismatches/)
    expectSameOutput(wasm, js)
    expect(queryState(wasm)).toEqual(queryState(js))
  }, 900_000)

  // (Bun: shared WebAssembly memory, Atomics and worker threads as in Node)
  it.runIf(bunInstalled)(
    "runs the page queries in WASM with Bun",
    () => {
      const js = createSite()
      const wasm = createSite()
      // (Bun and Node builds differ in their HTML: both sites are built with Bun)
      build(js, { LITTLE_GATSBY_WASM_DATA: "0" }, { clean: true, bun: true })
      const strict = { LITTLE_GATSBY_WASM_DATA: "verify", LITTLE_GATSBY_WASM_DATA_STRICT: "1" }
      const workers = build(wasm, strict, { clean: true, bun: true })
      expect(workers).toMatch(/wasm-data: \d+ pages in WASM \(query workers.*, 0 mismatches/)
      expectSameOutput(wasm, js)
      const cold = build(wasm, {}, { clean: true, workers: false, bun: true })
      expect(wasmLine(cold, "main thread")?.fallbacks, cold).toBe(FALLBACKS)
      expectSameOutput(wasm, js)
      expect(queryState(wasm)).toEqual(queryState(js))
    },
    600_000,
  )
})
