#!/usr/bin/env node
// Page query benchmark: the page queries of this site with about N pages, run the way a query
// worker runs them, in a worker thread: load the logfile store, build the schema, then run every
// page's query (batches of 50 pages at a time), JSON.stringify and hash its result and serialize
// its dependencies. Measures only that query loop (no API server, no rendering).
//
//   node query-bench.mjs --pages 10000 [--runs 3] [--engine-only] [--fresh]
//   bun query-bench.mjs --pages 10000
//
// The nodes are Post, Author and Category nodes with the schema of ./gatsby-node.mjs (the large
// profile's references, without its extra sections), the pages its pages: posts by id with @link
// (author, categories, 6 related posts) and @dateformat, list pages (sort, skip/limit), tag pages,
// and author and category pages (filters on linked nodes).
//
//   --pages        about this many pages: posts, list pages (20 posts each), 20 tag pages, 200
//                  author and 30 category pages
//   --engine-only  without the JSON.stringify and hash of the results
//   --dist         the goatly build to measure (default: ../../packages/goatly/dist)
//   --runs         query runs (each in a new process), the median is printed
//
// The nodes are written once to a logfile store in the temp directory (--dir; --fresh writes them
// again). Prints the median time and pages per second, the worker's peak and retained heap, the
// process' peak RSS and a digest of all results and recorded dependencies: the same digest, the
// same results. `--phase query --dir <dir> --profile <file>` writes a CPU profile of the query loop
// (Node), `--main-thread` runs it without a worker (e.g. for `bun --cpu-prof`).
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"

const isBun = typeof Bun !== "undefined"
const args = isMainThread ? process.argv.slice(2) : workerData.argv
const option = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1]
}
const DIST = path.resolve(
  option("--dist", path.join(import.meta.dirname, "../../packages/goatly/dist")),
)
const mod = (file) => import(pathToFileURL(path.join(DIST, "node", file)).href)
/** drops the query engine's caches (the Rust engine's, or those of an older build's JS engine) */
async function clearCaches() {
  try {
    ;(await mod("engine/index.js")).clearEngineCaches()
  } catch {
    ;(await mod("schema/query-engine.js")).clearQueryEngineCaches()
  }
}
const pagesWanted = Number(option("--pages", 10000))
const phase = option("--phase", "driver")
const dir = option("--dir", path.join(os.tmpdir(), `goatly-qbench-api-${pagesWanted}`))
const gc = () => (isBun ? Bun.gc(true) : globalThis.gc?.())

const AUTHORS = 200
const CATEGORIES = 30
const TAGS = 20
const PER_PAGE = 20
/** posts for about `pages` pages: posts + lists (1/20) + tags + authors + categories */
const postsFor = (pages) => Math.max(100, Math.round((pages - TAGS - AUTHORS - CATEGORIES) / 1.05))

const words =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco".split(
    " ",
  )
function text(seed, n) {
  let s = seed >>> 0
  const out = []
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    out.push(words[s % words.length])
  }
  return out.join(" ")
}

const API_TYPES = `
  type Post implements Node @dontInfer {
    postId: Int!
    slug: String!
    title: String!
    date: Date! @dateformat
    updatedAt: Date! @dateformat
    description: String!
    tags: [String!]!
    excerpt: String!
    readingTime: Int!
    body: String!
    author: Author @link
    categories: [Category!] @link
    related: [Post!] @link
    images: [PostImage!]
    seo: PostSeo
  }
  type PostImage { url: String! alt: String! width: Int! height: Int! }
  type PostSeo { title: String! description: String! canonical: String! noindex: Boolean! }
  type Author implements Node @dontInfer {
    authorId: Int!
    slug: String!
    name: String!
    bio: String!
    avatar: PostImage!
    updatedAt: Date! @dateformat
  }
  type Category implements Node @dontInfer {
    categoryId: Int!
    slug: String!
    name: String!
    description: String!
    updatedAt: Date! @dateformat
  }
`

const QUERIES = {
  post: `query BenchPost($id: String!) {
      post(id: { eq: $id }) {
        body readingTime title description date(formatString: "MMMM DD, YYYY") tags
        author { name slug avatar { url } }
        categories { name slug }
        images { url alt width height }
        seo { title description canonical noindex }
        related { slug title excerpt date(formatString: "MMMM DD, YYYY") author { name } }
      }
    }`,
  list: `query BenchList($skip: Int!, $limit: Int!) {
      allPost(sort: { date: DESC }, limit: $limit, skip: $skip) {
        nodes { excerpt slug title author { name slug } }
      }
    }`,
  tag: `query BenchTag($tag: String!) {
      allPost(filter: { tags: { in: [$tag] } }, sort: { date: DESC }, limit: 50) {
        totalCount nodes { slug title }
      }
    }`,
  author: `query BenchAuthor($id: String!) {
      author(id: { eq: $id }) { name bio avatar { url } }
      allPost(filter: { author: { id: { eq: $id } } }, sort: { date: DESC }, limit: 50) {
        totalCount nodes { slug title excerpt date(formatString: "MMMM DD, YYYY") }
      }
    }`,
  category: `query BenchCategory($id: String!) {
      category(id: { eq: $id }) { name description }
      allPost(filter: { categories: { elemMatch: { id: { eq: $id } } } }, sort: { date: DESC }, limit: 50) {
        totalCount nodes { slug title author { name } }
      }
    }`,
}

async function setup() {
  const { resetStore, store } = await mod("redux/index.js")
  const { setDataStore, LogFileDataStore } = await mod("datastore/index.js")
  const actions = await mod("actions/index.js")
  const { reporter } = await mod("reporter.js")
  resetStore()
  reporter.silent = true
  store.dispatch({ type: "SET_SITE_FLATTENED_PLUGINS", payload: [] })
  const ds = new LogFileDataStore({ dir: path.join(dir, "store") })
  setDataStore(ds)
  actions.resetActionCaches()
  await clearCaches()
  const plugin = { name: "bench", id: "bench", version: "1.0.0" }
  actions.getActionsForApi("createSchemaCustomization", plugin).createTypes(API_TYPES)
  return { ds, actions, plugin, store }
}

const nodeId = (type, i) => `${type}-${String(i).padStart(7, "0")}-5c2e-5a1b-9f3d-6b7e8a9c0d1e`

async function source() {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const { ds, actions, plugin } = await setup()
  const { createNode } = actions.getActionsForApi("sourceNodes", plugin)
  const { createContentDigest } = await mod("utils/content-digest.js")
  const posts = postsFor(pagesWanted)
  const base = Date.UTC(2015, 0, 1)
  const updatedAt = new Date(base).toISOString()
  for (let a = 0; a < AUTHORS; a++) {
    const data = {
      authorId: a,
      slug: `author-${a}`,
      name: `Author ${a} ${text(a, 2)}`,
      bio: text(a + 7, 60),
      avatar: {
        url: `https://images.example.com/authors/${a}.jpg`,
        alt: `Portrait ${a}`,
        width: 256,
        height: 256,
      },
      updatedAt,
    }
    createNode({
      ...data,
      id: nodeId("author", a),
      parent: null,
      children: [],
      internal: { type: "Author", contentDigest: createContentDigest(data) },
    })
  }
  for (let c = 0; c < CATEGORIES; c++) {
    const data = {
      categoryId: c,
      slug: `category-${c}`,
      name: `Category ${c}`,
      description: text(c + 11, 12),
      updatedAt,
    }
    createNode({
      ...data,
      id: nodeId("category", c),
      parent: null,
      children: [],
      internal: { type: "Category", contentDigest: createContentDigest(data) },
    })
  }
  for (let i = 0; i < posts; i++) {
    const date = new Date(base + ((i * 7919) % posts) * 3600_000 * 7).toISOString()
    const tags = [`tag-${i % TAGS}`, `tag-${(i * 7) % TAGS}`]
    const body = `<p>${text(i, 120)}</p>\n<h2>${text(i + 1, 4)}</h2>\n<p>${text(i + 2, 140)}</p>`
    const excerpt = text(i + 3, 20) + "…"
    const related = new Set()
    for (const off of [1, 2, 3, 97, 389, 1543])
      if ((i + off) % posts !== i) related.add((i + off) % posts)
    const data = {
      postId: i,
      slug: `post-${i}`,
      title: `Post ${i}: ${text(i + 4, 4)}`,
      date,
      updatedAt,
      description: text(i + 5, 10),
      tags,
      excerpt,
      readingTime: 1 + (i % 5),
      body,
      author: nodeId("author", (i * 13) % AUTHORS),
      categories: [...new Set([i % CATEGORIES, (i * 7 + 3) % CATEGORIES])].map((c) =>
        nodeId("category", c),
      ),
      related: [...related].map((r) => nodeId("post", r)),
      images: Array.from({ length: 8 }, (_, n) => ({
        url: `https://images.example.com/posts/${i}/${n}.jpg`,
        alt: text(i + n, 5),
        width: 1200,
        height: 800 - (n % 3) * 100,
      })),
      seo: {
        title: `Post ${i} | Benchmark`,
        description: text(i + 5, 10),
        canonical: `https://example.com/posts/post-${i}/`,
        noindex: i % 50 === 0,
      },
    }
    createNode({
      ...data,
      id: nodeId("post", i),
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: createContentDigest(data) },
    })
  }
  await ds.ready()
  await ds.persist()
  ds.close?.()
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ posts }))
}

function peakRssMb() {
  try {
    const m = /VmHWM:\s+(\d+) kB/.exec(fs.readFileSync("/proc/self/status", "utf8"))
    return m ? Math.round(Number(m[1]) / 1024) : undefined
  } catch {
    return undefined
  }
}

async function query() {
  const { posts } = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"))
  const { ds } = await setup()
  if (!(await ds.load())) throw new Error("could not load the store")
  const { buildSchema } = await mod("schema/index.js")
  const { runGraphQL, pageResultJson } = await mod("query/graphql-runner.js")
  const { QueryDependencies } = await mod("query/dependencies.js")
  const { hashString, serializeDependencies } = await mod("build/incremental.js")
  const { nodeTypeOf } = await mod("datastore/index.js")
  // (the engine writes the JSON of page queries: older builds return objects to serialize)
  const engineJson = typeof pageResultJson === "function"
  await clearCaches()
  await buildSchema()
  const q = QUERIES
  const pages = []
  for (let i = 0; i < posts; i++)
    pages.push({ path: `/posts/post-${i}/`, query: q.post, context: { id: nodeId("post", i) } })
  const numPages = Math.ceil(posts / PER_PAGE)
  for (let i = 0; i < numPages; i++)
    pages.push({
      path: i ? `/page/${i + 1}/` : "/",
      query: q.list,
      context: { limit: PER_PAGE, skip: i * PER_PAGE, numPages, currentPage: i + 1 },
    })
  for (let t = 0; t < TAGS; t++)
    pages.push({ path: `/tags/tag-${t}/`, query: q.tag, context: { tag: `tag-${t}` } })
  for (let a = 0; a < AUTHORS; a++)
    pages.push({
      path: `/authors/author-${a}/`,
      query: q.author,
      context: { id: nodeId("author", a) },
    })
  for (let c = 0; c < CATEGORIES; c++)
    pages.push({
      path: `/categories/category-${c}/`,
      query: q.category,
      context: { id: nodeId("category", c) },
    })
  // (interleaved like a build hands pages to workers: in createPage order)
  gc()
  const heapStart = process.memoryUsage().heapUsed
  let heapPeak = heapStart
  let errors = 0
  let digest = 0
  const BATCH = Number(option("--batch", 50))
  const engineOnly = args.includes("--engine-only")
  let session
  if (option("--profile")) {
    const inspector = await import("node:inspector")
    session = new inspector.Session()
    session.connect()
    const post = (m, p) =>
      new Promise((res, rej) => session.post(m, p, (e, r) => (e ? rej(e) : res(r))))
    session.postAsync = post
    await post("Profiler.enable")
    await post("Profiler.setSamplingInterval", { interval: 100 })
    await post("Profiler.start")
  }
  const t0 = performance.now()
  for (let b = 0; b < pages.length; b += BATCH) {
    const batch = pages.slice(b, b + BATCH)
    const results = await Promise.all(
      batch.map(async (page) => {
        const deps = new QueryDependencies()
        // (like the query worker: the result is only serialized)
        const res = await runGraphQL(page.query, { ...page, ...page.context }, page.path, deps, {
          plainObjects: true,
          json: engineJson,
        })
        if (res.errors?.length) {
          errors++
          if (errors < 3) console.error(page.path, res.errors.map((e) => e.message).join("\n"))
        }
        if (engineOnly) return [0, "", ""]
        const resultJson = engineJson
          ? pageResultJson(res.json, page.context)
          : JSON.stringify({ data: res.data, pageContext: page.context })
        const hash = hashString(resultJson)
        const { n, c } = serializeDependencies(deps, nodeTypeOf)
        return [resultJson.length, hash, hashString(n.join(",") + "|" + c.join(",")), ""]
      }),
    )
    for (const [len, hash, n] of results) {
      const h = hash + n
      for (let k = 0; k < h.length; k++) digest = (Math.imul(digest, 31) + h.charCodeAt(k)) >>> 0
      digest = (Math.imul(digest, 31) + len) >>> 0
    }
    if ((b / BATCH) % 16 === 0) {
      const h = process.memoryUsage().heapUsed
      if (h > heapPeak) heapPeak = h
    }
  }
  const ms = performance.now() - t0
  if (session) {
    const { profile } = await session.postAsync("Profiler.stop")
    fs.writeFileSync(option("--profile"), JSON.stringify(profile))
  }
  const heapEnd = process.memoryUsage().heapUsed
  gc()
  const heapAfterGc = process.memoryUsage().heapUsed
  if (option("--snapshot")) (await import("node:v8")).writeHeapSnapshot(option("--snapshot"))
  let stats
  try {
    stats = (await mod("query/execute.js")).executeStats
  } catch {}
  const out = {
    executor: stats ? `${stats.planned} planned, ${stats.fallbacks} fallbacks` : "graphql-js",
    runtime: isBun ? `bun ${Bun.version}` : `node ${process.versions.node}`,
    pages: pages.length,
    ms: Math.round(ms),
    perSec: Math.round(pages.length / (ms / 1000)),
    errors,
    digest,
    heapPeakMb: Math.round(Math.max(heapPeak, heapEnd) / 1048576),
    heapRetainedMb: Math.round(heapAfterGc / 1048576),
    rssPeakMb: peakRssMb(),
  }
  return out
}

if (!isMainThread) parentPort.postMessage(await query())
else if (phase === "source") await source()
else if (phase === "query" && args.includes("--main-thread"))
  console.log(JSON.stringify(await query()))
else if (phase === "query") {
  // (in a worker thread, like a query worker: e.g. the logfile store's smaller node cache)
  const worker = new Worker(import.meta.filename, { workerData: { argv: args } })
  const out = await new Promise((resolve, reject) => {
    worker.once("message", resolve)
    worker.once("error", reject)
  })
  out.rssPeakMb = peakRssMb()
  console.log(JSON.stringify(out))
  await worker.terminate()
} else {
  const runtime = option("--runtime", isBun ? "bun" : "node")
  const runs = Number(option("--runs", 3))
  const self = import.meta.filename
  const exec = (p) => {
    const cmd = runtime === "bun" ? "bun" : process.execPath
    const extra = runtime === "bun" ? [] : ["--expose-gc"]
    const r = spawnSync(
      cmd,
      [
        ...extra,
        self,
        "--phase",
        p,
        "--pages",
        String(pagesWanted),
        "--dir",
        dir,
        "--dist",
        DIST,
        ...(option("--batch") ? ["--batch", option("--batch")] : []),
        ...(args.includes("--engine-only") ? ["--engine-only"] : []),
      ],
      { encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, NODE_ENV: "production" } },
    )
    if (r.status !== 0) throw new Error(`${p} failed: ${r.stderr}`)
    return r.stdout
  }
  if (!fs.existsSync(path.join(dir, "meta.json")) || args.includes("--fresh")) exec("source")
  const results = []
  for (let r = 0; r < runs; r++) {
    const line = exec("query").trim().split("\n").pop()
    const res = JSON.parse(line)
    results.push(res)
    console.error(JSON.stringify(res))
  }
  const median = (k) =>
    results.map((r) => r[k]).sort((a, b) => a - b)[Math.floor(results.length / 2)]
  console.log(
    JSON.stringify({
      runtime: results[0].runtime,
      pages: results[0].pages,
      ms: median("ms"),
      perSec: median("perSec"),
      heapPeakMb: median("heapPeakMb"),
      heapRetainedMb: median("heapRetainedMb"),
      rssPeakMb: median("rssPeakMb"),
      digest: results[0].digest,
      errors: results[0].errors,
    }),
  )
}
