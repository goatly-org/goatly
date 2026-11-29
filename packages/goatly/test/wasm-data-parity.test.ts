import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Packr } from "msgpackr"
import type { BatchPage, BatchResult, DataHost, PlanIR } from "@goatly/wasm"
import * as actions from "../src/node/actions"
import { serializeDependencies } from "../src/node/build/incremental"
import { NODE_CODEC } from "../src/node/datastore/codec"
import { LogFileDataStore, nodeTypeOf, setDataStore } from "../src/node/datastore"
import { QueryDependencies } from "../src/node/query/dependencies"
import { preparedDocument, runGraphQL } from "../src/node/query/graphql-runner"
import { resetStore, store } from "../src/node/redux"
import { reporter } from "../src/node/reporter"
import { buildSchema, getSchema } from "../src/node/schema"
import { clearQueryEngineCaches } from "../src/node/schema/query-engine"
import { createContentDigest } from "../src/node/utils/content-digest"
import { createNodeId } from "../src/node/utils/create-node-id"
import { prepareWorkerWasm } from "../src/node/wasm-data/host"
import { lowerQuery } from "../src/node/wasm-data/lower"
import { GATE_CALL, GATE_STOPPED, resultJsonOf } from "../src/node/wasm-data/runner"

/**
 * goatly-data.wasm against goatly's own query engine, page by page: a small site like
 * examples/benchmark-api, with edge cases (missing and wrong-type links, duplicate and empty
 * tags, Date objects, a non-canonical date, unicode, a float Int, null objects, more than 32
 * record structures, a type no plan reads, values no plan can render) is sourced into a logfile
 * store and persisted; every page's query runs with runGraphQL (the expected result JSON and
 * dependencies), is lowered with wasm-data/lower.ts (it must produce the plans of the crate's
 * fixture), and runs in WASM – in this thread and in two worker threads on the same shared memory,
 * whose buffers are freed whether they detach or are terminated (and a worker whose call gate is
 * closed makes no call).
 *
 * `GOATLY_DATA_WRITE_FIXTURES=1` writes the Rust tests' fixtures instead (crate/tests/fixtures of
 * @goatly/wasm, from a site of 40 posts): values.json, msgpackr-encoded node values and what
 * msgpackr decodes them to, and site/, the store, the plans and every page's expected result.
 */

const wasmPkg = path.resolve(import.meta.dirname, "../../goatly-wasm")
const wasmEntry = path.join(wasmPkg, "dist/index.js")
const fixtures = path.join(wasmPkg, "crate/tests/fixtures")
const ready = fs.existsSync(path.join(wasmPkg, "dist/goatly-data.wasm")) && fs.existsSync(wasmEntry)
const writeFixtures = process.env.GOATLY_DATA_WRITE_FIXTURES === "1"
const POSTS = writeFixtures ? 40 : 120
const AUTHORS = 12
const CATEGORIES = 6
const TAGS = 9

const TYPES = `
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
const FMT = `date(formatString: "MMMM DD, YYYY")`
const QUERIES: Record<string, string> = {
  post: `query BenchPost($id: String!) {
      post(id: { eq: $id }) {
        body readingTime title description ${FMT} tags
        author { name slug avatar { url } }
        categories { name slug }
        images { url alt width height }
        seo { title description canonical noindex }
        related { slug title excerpt ${FMT} author { name } }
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
        totalCount nodes { slug title excerpt ${FMT} }
      }
    }`,
  category: `query BenchCategory($id: String!) {
      category(id: { eq: $id }) { name description }
      allPost(filter: { categories: { elemMatch: { id: { eq: $id } } } }, sort: { date: DESC }, limit: 50) {
        totalCount nodes { slug title author { name } }
      }
    }`,
  // variants: aliases, __typename (fields and connection), multi-field sort, Date leaf of Date
  // objects, unsorted eq, `in` with a list variable, Int eq, skip/limit edges, >200 link deps
  aliases: `query V1($id: String!) {
      __typename
      p: post(id: { eq: $id }) { __typename t: title id when: updatedAt date tags }
      q: post(id: { eq: "nope" }) { title }
    }`,
  multiSort: `query V2($skip: Int!) {
      allPost(sort: [{ readingTime: ASC }, { date: DESC }], skip: $skip, limit: 7) {
        __typename totalCount nodes { postId readingTime updatedAt }
      }
    }`,
  byUpdated: `query V3 {
      allPost(sort: { updatedAt: DESC }, limit: 5) { nodes { slug updatedAt } }
    }`,
  unsortedEq: `query V4($tag: String) {
      allPost(filter: { tags: { eq: $tag } }) { totalCount nodes { postId } }
    }`,
  tagsIn: `query V5($tags: [String!]) {
      allPost(filter: { tags: { in: $tags } }, sort: { date: ASC }, limit: 30, skip: 3) { totalCount nodes { slug } }
    }`,
  byPostId: `query V6($n: Int!) {
      allPost(filter: { postId: { eq: $n } }) { nodes { slug author { slug } } }
    }`,
  edges: `query V7($skip: Int!, $limit: Int!) {
      allPost(sort: { date: DESC }, skip: $skip, limit: $limit) { totalCount nodes { slug } }
    }`,
  relatedTo: `query V8($id: String!) {
      allPost(filter: { related: { elemMatch: { id: { eq: $id } } } }, sort: { date: DESC }, limit: 3) {
        totalCount nodes { slug }
      }
    }`,
  allAuthors: `query V9 {
      allAuthor(sort: { name: ASC }) { nodes { id slug updatedAt } }
    }`,
}
const NAMES = Object.keys(QUERIES)

/** queries the lowering must reject (they run in JS) */
const UNSUPPORTED: Record<string, string> = {
  regex: `{ allPost(filter: { title: { regex: "/a/" } }) { totalCount } }`,
  twoPredicates: `{ allPost(filter: { slug: { eq: "a" }, title: { eq: "b" } }) { totalCount } }`,
  edges: `{ allPost { edges { node { slug } } } }`,
  distinct: `{ allPost { distinct(field: { tags: SELECT }) } }`,
  sortByLink: `{ allPost(sort: { author: { name: ASC } }) { nodes { slug } } }`,
  fromNow: `query($id: String!) { post(id: { eq: $id }) { date(fromNow: true) } }`,
  formatVar: `query($id: String!, $f: String) { post(id: { eq: $id }) { date(formatString: $f) } }`,
  locale: `query($id: String!) { post(id: { eq: $id }) { date(formatString: "MMMM", locale: "de") } }`,
  bySlug: `query($s: String!) { post(slug: { eq: $s }) { title } }`,
  skipVar: `query($id: String!, $b: Boolean!) { post(id: { eq: $id }) { title @skip(if: $b) } }`,
  filterVar: `query($f: PostFilterInput) { allPost(filter: $f) { totalCount } }`,
}

// authors get UUID ids (createNodeId), posts and categories string ids (the id table's two kinds)
const authorId = (a: number) => createNodeId(`author-${a}`, "bench")
const postId = (i: number) => `post-${String(i).padStart(5, "0")}`
const categoryId = (c: number) => `category/${c}`

const words =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua".split(
    " ",
  )
function text(seed: number, n: number) {
  let s = seed >>> 0
  const out: string[] = []
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    out.push(words[s % words.length]!)
  }
  return out.join(" ")
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-data-parity-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

/** the store, the schema and the node types, as a query worker has them */
async function setup() {
  resetStore()
  reporter.silent = true
  store.dispatch({ type: "SET_SITE_FLATTENED_PLUGINS", payload: [] })
  const ds = new LogFileDataStore({ dir: path.join(dir, "store") })
  setDataStore(ds)
  actions.resetActionCaches()
  clearQueryEngineCaches()
  const plugin = { name: "bench", id: "bench", version: "1.0.0" }
  actions.getActionsForApi("createSchemaCustomization", plugin as any).createTypes!(TYPES)
  return { ds, plugin }
}

async function source() {
  const { ds, plugin } = await setup()
  const { createNode } = actions.getActionsForApi("sourceNodes", plugin as any) as any
  const base = Date.UTC(2015, 0, 1)
  const make = (type: string, id: string, data: Record<string, unknown>) =>
    createNode({
      ...data,
      id,
      parent: null,
      children: [],
      internal: { type, contentDigest: createContentDigest(data) },
    })
  for (let a = 0; a < AUTHORS; a++)
    make("Author", authorId(a), {
      authorId: a,
      slug: `author-${a}`,
      name: a === 3 ? `Zoë "Z" \\ Ångström 😀` : `Author ${a} ${text(a, 2)}`,
      bio: text(a + 7, 40),
      avatar: {
        url: `https://images.example.com/authors/${a}.jpg`,
        alt: `Portrait ${a}`,
        width: 256,
        height: 256,
      },
      updatedAt: new Date(base + a * 86400_000).toISOString(),
    })
  for (let c = 0; c < CATEGORIES; c++)
    make("Category", categoryId(c), {
      categoryId: c,
      slug: `category-${c}`,
      name: `Category ${c}`,
      description: text(c + 11, 12),
      updatedAt: new Date(base).toISOString(),
    })
  // a type no plan reads (ids only in the store): a post links to one of them (wrong type)
  for (let s = 0; s < 5; s++) make("Misc", `misc-${s}`, { n: s })
  for (let i = 0; i < POSTS; i++) {
    let date = new Date(base + ((i * 7919) % POSTS) * 3600_000 * 7).toISOString()
    if (i % 97 === 5) date = date.slice(0, 10) // (canonical, date only)
    if (i === 41) date = "2015-03-04 10:00:00" // (not canonical: @dateformat falls back)
    const tags = i % 53 === 7 ? [] : [`tag-${i % TAGS}`, `tag-${(i * 7) % TAGS}`]
    if (i % 31 === 2) tags.push(`tag-${i % TAGS}`) // (a duplicate tag)
    const body =
      i % 89 === 3
        ? `short ${i}`
        : `<p>${text(i, 120)}</p>\n<h2>${text(i + 1, 4)}</h2>\n<p>${text(i + 2, 140)}</p>`
    let author: string | undefined = authorId((i * 5) % AUTHORS)
    if (i % 43 === 1) author = undefined
    if (i % 47 === 2) author = authorId(999) // (missing)
    if (i % 59 === 3) author = categoryId(1) // (wrong type)
    if (i === 77) author = "misc-1" // (a type without projection)
    const categories = [...new Set([i % CATEGORIES, (i * 7 + 3) % CATEGORIES])].map(categoryId)
    if (i % 37 === 4) categories.push(categoryId(42)) // (missing)
    if (i % 41 === 6) categories.push(authorId(0)) // (wrong type)
    const related: string[] = []
    for (const off of [1, 2, 3, 97])
      if ((i + off) % POSTS !== i) related.push(postId((i + off) % POSTS))
    if (i % 61 === 9) related.push("post-missing")
    make("Post", postId(i), {
      postId: i,
      slug: `post-${i}`,
      title:
        i % 50 === 1
          ? `Post ${i}: "quotes" \\ back\tslash \u2028 sep \u0001 ctrl é 😀 \ud83d`
          : `Post ${i}: ${text(i + 4, 4)}`,
      date,
      updatedAt: new Date(base + (i % 17) * 1000 + (i % 3)),
      description: text(i + 5, 10),
      tags,
      excerpt: text(i + 3, 20) + "…",
      readingTime: i === 13 ? 1.5 : 1 + (i % 5),
      body,
      author,
      categories,
      related,
      images:
        i % 23 === 0
          ? null
          : Array.from({ length: 1 + (i % 3) }, (_, n) => ({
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
      // not in the schema: >32 record structures (two-byte record ids), a mixed-type field, and
      // values a plan can't render
      meta: { [`k${i % 45}`]: i, [`j${i % 7}`]: [i, { deep: `x${i}` }] },
      mixed: i % 2 ? i : `s${i}`,
      weird: i % 3 === 0 ? new Set([i]) : i % 3 === 1 ? new Map([["a", i]]) : BigInt(i),
    })
  }
  await ds.ready()
  await ds.persist()
}

interface TestPage {
  q: string
  path: string
  context: Record<string, unknown> | undefined
}

function pagesOf(): TestPage[] {
  const pages: TestPage[] = []
  const add = (q: string, p: string, context?: Record<string, unknown>) =>
    pages.push({ q, path: p, context })
  for (let i = 0; i < POSTS; i++) add("post", `/posts/post-${i}/`, { id: postId(i) })
  add("post", `/posts/missing/`, { id: "nope" })
  add("post", `/posts/wrong-type/`, { id: categoryId(2) })
  const per = 20
  const numPages = Math.ceil(POSTS / per)
  for (let i = 0; i < numPages; i++)
    add("list", i ? `/page/${i + 1}/` : "/", {
      limit: per,
      skip: i * per,
      numPages,
      currentPage: i + 1,
    })
  for (let t = 0; t <= TAGS; t++) add("tag", `/tags/tag-${t}/`, { tag: `tag-${t}` })
  for (let a = 0; a < AUTHORS; a++) add("author", `/authors/author-${a}/`, { id: authorId(a) })
  add("author", `/authors/missing/`, { id: authorId(999) })
  for (let c = 0; c < CATEGORIES; c++)
    add("category", `/categories/category-${c}/`, { id: categoryId(c) })
  add("category", `/categories/missing/`, { id: categoryId(42) })
  for (const i of [0, 1, 13, 50, 51]) add("aliases", `/v/aliases/${i}/`, { id: postId(i) })
  for (const s of [0, 5, 200, POSTS - 3]) add("multiSort", `/v/multi/${s}/`, { skip: s })
  add("byUpdated", `/v/updated/`, undefined)
  add("unsortedEq", `/v/eq/tag-3/`, { tag: "tag-3" })
  add("unsortedEq", `/v/eq/none/`, { tag: "tag-none" })
  add("tagsIn", `/v/in/2/`, { tags: ["tag-1", "tag-4", "tag-1"] })
  add("tagsIn", `/v/in/scalar/`, { tags: "tag-2" })
  for (const n of [0, 1, 2, 77, 999]) add("byPostId", `/v/id/${n}/`, { n })
  for (const [s, l] of [
    [0, 0],
    [POSTS - 2, 10],
    [POSTS + 5, 3],
    [10, 1000],
  ])
    add("edges", `/v/edges/${s}-${l}/`, { skip: s, limit: l })
  for (const i of [0, 5, 10]) add("relatedTo", `/v/related/${i}/`, { id: postId(i) })
  add("allAuthors", `/v/authors/`, {})
  return pages
}

/** pages whose WASM fallback is by design: they read post 41's non-canonical date (dayjs) */
function expectedFallbacks() {
  const out = new Set(["/posts/post-41/", `/authors/author-${(41 * 5) % AUTHORS}/`])
  for (let i = 0; i < POSTS; i++)
    for (const off of [1, 2, 3, 97]) if ((i + off) % POSTS === 41) out.add(`/posts/post-${i}/`)
  return out
}

interface Expected {
  errors?: string[]
  data: string
  resultJson: string
  n: string[]
  c: string[]
}

function varsOf(ir: PlanIR, page: TestPage) {
  const all: Record<string, unknown> = { ...page, ...page.context }
  const vars: Record<string, unknown> = {}
  for (const d of ir.vars) if (all[d.name] !== undefined) vars[d.name] = all[d.name]
  return JSON.stringify(vars)
}

/** a key-sorted copy (plans compared regardless of key order) */
const sorted = (x: unknown): unknown =>
  Array.isArray(x)
    ? x.map(sorted)
    : x && typeof x === "object"
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, sorted((x as any)[k])]),
        )
      : x

/** the crate's fixture plans: the lowered queries, then plans Rust must reject */
const fixturePlans = (): Array<{ name: string; ir: PlanIR; ok: boolean }> =>
  JSON.parse(fs.readFileSync(path.join(fixtures, "site/plans.json"), "utf8"))

describe.skipIf(!ready && !process.env.CI)(
  "goatly-data.wasm parity with the JS query engine",
  () => {
    let lib: typeof import("@goatly/wasm")
    let ds: LogFileDataStore
    const pages = pagesOf()
    const want: Expected[] = []
    const irs: Record<string, PlanIR> = {}

    beforeAll(async () => {
      lib = await import("@goatly/wasm")
      await source()
      ;({ ds } = await setup())
      if (!(await ds.load())) throw new Error("could not load the store")
      await buildSchema()
      for (const page of pages) {
        const deps = new QueryDependencies()
        const res = await runGraphQL(
          QUERIES[page.q]!,
          { ...page, ...page.context },
          page.path,
          deps,
          { plainObjects: true },
        )
        const { n, c } = serializeDependencies(deps, nodeTypeOf)
        want.push({
          errors: res.errors?.map((e) => e.message),
          data: JSON.stringify(res.data),
          resultJson: JSON.stringify({ data: res.data, pageContext: page.context }),
          n,
          c,
        })
      }
    }, 120_000)

    it("lowers the queries to the crate fixture's plans, and rejects what WASM does not run", () => {
      const schema = getSchema()
      const expected = new Map(fixturePlans().map((p) => [p.name, p]))
      for (const name of NAMES) {
        const prepared = preparedDocument(QUERIES[name]!, schema)
        expect(prepared.errors, name).toEqual([])
        const lowered = lowerQuery(schema, prepared.document)
        expect("ir" in lowered ? undefined : lowered.unsupported, name).toBeUndefined()
        irs[name] = (lowered as { ir: PlanIR }).ir
        // (the fixture's connection `"typename"` is the same as `{ typename: connType }`)
        const fixture = JSON.parse(
          JSON.stringify(expected.get(name)!.ir).replaceAll(
            '["__typename","typename"]',
            '["__typename",{"typename":"PostConnection"}]',
          ),
        )
        if (!writeFixtures) expect(sorted(irs[name]), name).toEqual(sorted(fixture))
      }
      for (const [name, query] of Object.entries(UNSUPPORTED)) {
        const prepared = preparedDocument(query, schema)
        expect(prepared.errors, name).toEqual([])
        expect(lowerQuery(schema, prepared.document), name).toHaveProperty("unsupported")
      }
    })

    /** every page's batch entry, and the checks of a run of all of them against runGraphQL */
    const pageChecks = () => {
      const batch: BatchPage[] = pages.map((p) => ({
        planId: NAMES.indexOf(p.q),
        vars: varsOf(irs[p.q]!, p),
      }))
      const fallbacks = expectedFallbacks()
      const compare = (got: BatchResult[]) => {
        const differ: string[] = []
        got.forEach((g, i) => {
          const page = pages[i]!
          const w = want[i]!
          if (g.status !== 0) {
            // (a fallback where the JS path reports an error, or by design)
            if (!w.errors && !fallbacks.has(page.path)) differ.push(`${page.path}: ${g.reason}`)
            return
          }
          if (w.errors) differ.push(`${page.path}: ok in WASM, errors in JS`)
          else if (resultJsonOf(page as any, g.data) !== w.resultJson)
            differ.push(`${page.path}: ${g.data.slice(0, 200)} vs ${w.data.slice(0, 200)}`)
          else if (g.n.join("\n") !== w.n.join("\n") || g.c.join("\n") !== w.c.join("\n"))
            differ.push(`${page.path}: dependencies differ`)
        })
        expect(differ).toEqual([])
        expect(got.length).toBe(pages.length)
        expect(got.filter((g) => g.status === 0).length).toBeGreaterThan(pages.length * 0.9)
      }
      const runAll = (run: (b: BatchPage[]) => BatchResult[]) => {
        const got: BatchResult[] = []
        for (let i = 0; i < batch.length; i += 64) got.push(...run(batch.slice(i, i + 64)))
        return got
      }
      return { batch, compare, runAll }
    }

    it("answers every page as runGraphQL does, in this thread and in worker threads", async () => {
      const image = ds.persistedImage()!
      expect(image.segments).toHaveLength(1)
      const rejected = fixturePlans().filter((p) => !p.ok)
      const plans = [...NAMES.map((n) => irs[n]!), ...rejected.map((p) => p.ir)]
      const host = lib.createDataHost({ module: lib.loadDataModule()!, segments: image.segments })
      try {
        const res = host.build({ types: image.types, structures: image.structures, plans })
        NAMES.forEach((name, i) => expect(res.planIds[i], `${name}: ${res.reasons[i]}`).toBe(i))
        rejected.forEach((p, j) => expect(res.planIds[NAMES.length + j], p.name).toBe(-1))
        if (writeFixtures)
          writeSiteFixture(lib, image, plans, [...NAMES, ...rejected.map((p) => p.name)], want)

        const { batch, compare, runAll } = pageChecks()
        // this thread
        compare(runAll(host.runBatch))
        // two workers on the same memory, half the pages each: one detaches, one is terminated
        const before = host.bytesInUse()
        const half = Math.ceil(batch.length / 2)
        const parts = [batch.slice(0, half), batch.slice(half)]
        const results = await Promise.all(
          parts.map((part, slot) => runInWorker(host, part, slot === 0)),
        )
        compare(results.flat())
        // a worker stopped before its first call makes none (and allocates nothing)
        expect(await runInWorker(host, parts[0]!, true, true)).toEqual([])
        expect(await runInWorker(host, parts[0]!, false, true)).toEqual([])
        // (their input and output buffers, stacks and TLS blocks are freed)
        expect(host.bytesInUse()).toBe(before)
      } finally {
        host.close()
      }
    }, 120_000)

    it("reads the records from segment files: a record at the very end of one, the next at the start of the next", async () => {
      const image = ds.persistedImage()!
      const data = fs.readFileSync(image.segments[0]!.path)
      // the records' offsets, in file order: segments are cut at record boundaries, with 1 to 4
      // records each (the window's read-ahead and the cold reads meet a segment end all the time)
      const offsets = [
        ...new Set(image.types.flatMap((t) => [...t.addresses].map((a) => Math.floor(a / 65536)))),
      ].sort((a, b) => a - b)
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-wasm-segments-"))
      const segments: Array<{ base: number; length: number; path: string; from: number }> = []
      let end = 1 << 20
      for (let i = 0, k = 0; i < offsets.length; k++) {
        const j = Math.min(offsets.length, i + 1 + (k % 4))
        const from = offsets[i]!
        const to = j < offsets.length ? offsets[j]! : data.length
        // (every other one right after the previous one, the others after a gap)
        const base = k % 2 ? end : end + 4096 + k
        const file = path.join(dir, `segment-${k}`)
        fs.writeFileSync(file, data.subarray(from, to))
        segments.push({ base, length: to - from, path: file, from })
        end = base + (to - from)
        i = j
      }
      const segmentOf = (offset: number) => segments.findLast((s) => s.from <= offset)!
      const types = image.types.map((t) => ({
        ...t,
        addresses: Float64Array.from(t.addresses, (a) => {
          const offset = Math.floor(a / 65536)
          const s = segmentOf(offset)
          return (s.base + offset - s.from) * 65536 + (a % 65536)
        }),
      }))
      expect(segments.length).toBeGreaterThan(50)
      const table = segments.map(({ base, length, path }) => ({ base, length, path }))
      expect(lib.segmentIndexOf(table, segments[3]!.base)).toBe(3)
      expect(lib.segmentIndexOf(table, segments[3]!.base + segments[3]!.length, 3)).toBe(
        segments[4]!.base === segments[3]!.base + segments[3]!.length ? 4 : -1,
      )
      expect(lib.segmentIndexOf(table, 0)).toBe(-1)
      // (overlapping or unsorted segments are refused)
      expect(() =>
        lib.createDataHost({ module: lib.loadDataModule()!, segments: [table[1]!, table[0]!] }),
      ).toThrow(/overlap or are not sorted/)
      const host = lib.createDataHost({ module: lib.loadDataModule()!, segments: table })
      try {
        // (deleted, as a compaction deletes segments: read through the descriptors opened above)
        fs.rmSync(dir, { recursive: true, force: true })
        expect(host.segments()).toHaveLength(segments.length)
        const plans = NAMES.map((n) => irs[n]!)
        const res = host.build({ types, structures: image.structures, plans })
        NAMES.forEach((name, i) => expect(res.planIds[i], `${name}: ${res.reasons[i]}`).toBe(i))
        const { batch, compare, runAll } = pageChecks()
        compare(runAll(host.runBatch))
        compare(await runInWorker(host, batch, true))
      } finally {
        host.close()
        fs.rmSync(dir, { recursive: true, force: true })
      }
      expect(host.segments()).toEqual([])
    }, 120_000)

    it("stops query workers without blocking the main thread, and waits for a call to return", async () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-wasm-gates-"))
      const wasm = (await prepareWorkerWasm({
        ds,
        schema: getSchema(),
        queryTexts: [QUERIES.post!],
        componentQueries: { "/post.js": 0 },
        components: ["/post.js"],
        cacheDir,
      }))!
      expect(wasm).toBeDefined()
      try {
        wasm.build()
        const warn = reporter.warn
        const warned: string[] = []
        reporter.warn = (m: string) => void warned.push(m)
        try {
          const settled = (p: Promise<void>) =>
            Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 50))])
          // out of a call: terminated at once; it exited: its buffers are freed
          const idle = wasm.workerOptions()!
          expect(wasm.stopWorker(idle)).toBeUndefined()
          wasm.workerExited(idle)
          // in a call: a promise (the main thread is not blocked), settled when the call returns
          const busy = wasm.workerOptions()!
          const gates = new Int32Array(busy.gates)
          Atomics.store(gates, busy.gate, GATE_CALL)
          const t = performance.now()
          const waiting = wasm.stopWorker(busy)!
          expect(performance.now() - t).toBeLessThan(50)
          expect(waiting).toBeInstanceOf(Promise)
          expect(Atomics.load(gates, busy.gate) & GATE_STOPPED).toBe(GATE_STOPPED)
          expect(await settled(waiting)).toBe(false)
          Atomics.and(gates, busy.gate, ~GATE_CALL)
          expect(await settled(waiting)).toBe(true)
          wasm.workerExited(busy)
          // an exited worker is not waited for (also when its bit stayed set)
          const gone = wasm.workerOptions()!
          wasm.workerExited(gone)
          Atomics.or(gates, gone.gate, GATE_CALL)
          expect(wasm.stopWorker(gone)).toBeUndefined()
          expect(warned).toEqual([])
          // a worker that exits in a call stops the WASM side; one still in a call is then not waited for
          const stuck = wasm.workerOptions()!
          Atomics.store(gates, stuck.gate, GATE_CALL)
          const stuckStop = wasm.stopWorker(stuck)!
          const dying = wasm.workerOptions()!
          Atomics.store(gates, dying.gate, GATE_CALL)
          wasm.workerExited(dying)
          expect(warned).toHaveLength(1)
          expect(await settled(stuckStop)).toBe(true)
          expect(wasm.workerOptions()).toBeUndefined()
        } finally {
          reporter.warn = warn
        }
      } finally {
        wasm.close()
        fs.rmSync(cacheDir, { recursive: true, force: true })
      }
    })

    it.runIf(writeFixtures)("writes values.json", () => writeValuesFixture())
  },
)

/**
 * runs `pages` in a worker attached to the host's store, through a call gate (as a query worker);
 * then it detaches, or is terminated. `stopped`: the gate is closed before it starts (its calls
 * are refused)
 */
async function runInWorker(host: DataHost, pages: BatchPage[], detach: boolean, stopped = false) {
  const wd = host.workerData()
  const gate = new Int32Array(new SharedArrayBuffer(4))
  // (as host.ts: bit 1 while in a call, bit 2 once the worker is stopped)
  if (stopped) gate[0] = 2
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads")
    import(workerData.entry).then(({ attachData, CallRefused }) => {
      const g = new Int32Array(workerData.gate)
      const gate = {
        enter: () => Atomics.compareExchange(g, 0, 0, 1) === 0,
        leave: () => void Atomics.and(g, 0, ~1),
      }
      const data = attachData(workerData.wd, gate)
      // (before the first batch: no buffers, and reading their size allocates none)
      const bytesBefore = data.threadBytes()
      const out = []
      let refused = false
      try {
        for (let i = 0; i < workerData.pages.length; i += 64)
          out.push(...data.runBatch(workerData.pages.slice(i, i + 64)))
      } catch (e) {
        if (!(e instanceof CallRefused)) throw e
        refused = true
      }
      const bytesRan = data.threadBytes()
      const detached = workerData.detach ? data.detach() : undefined
      parentPort.postMessage({ out, bytesBefore, bytesRan, detached, bytesAfter: data.threadBytes(), refused })
      // (terminated by the test, without detaching)
      if (!workerData.detach) setInterval(() => {}, 1000)
    })`,
    {
      eval: true,
      workerData: { entry: pathToFileURL(wasmEntry).href, wd, pages, detach, gate: gate.buffer },
    },
  )
  try {
    const got = await new Promise<{
      out: BatchResult[]
      bytesBefore: number
      bytesRan: number
      detached?: boolean
      bytesAfter: number
      refused: boolean
    }>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    })
    expect(got.bytesBefore).toBe(0)
    expect(got.refused).toBe(stopped)
    if (stopped) {
      expect(got.out).toEqual([])
      expect(got.bytesRan).toBe(0)
      if (detach) expect(got.detached).toBe(false)
    } else {
      expect(got.bytesRan).toBeGreaterThan(0)
      if (detach) {
        expect(got.detached).toBe(true)
        expect(got.bytesAfter).toBe(0)
      }
    }
    // (the gate is open again after every call)
    expect(Atomics.load(gate, 0) & 1).toBe(0)
    return got.out
  } finally {
    await worker.terminate()
    host.releaseWorker(wd)
  }
}

/** crate/tests/fixtures/site: the Rust site test's inputs */
function writeSiteFixture(
  lib: typeof import("@goatly/wasm"),
  image: NonNullable<ReturnType<LogFileDataStore["persistedImage"]>>,
  plans: PlanIR[],
  planNames: string[],
  want: Expected[],
) {
  const to = path.join(fixtures, "site")
  fs.rmSync(to, { recursive: true, force: true })
  fs.mkdirSync(to, { recursive: true })
  fs.copyFileSync(image.segments[0]!.path, path.join(to, "data.bin"))
  // (the config goatly_init gets: what createDataHost's build passes)
  const projection = lib.projectionOf(plans)
  const types = [...image.types]
  let free = Math.max(-1, ...types.map((t) => t.index)) + 1
  for (const name of projection.keys())
    if (!types.some((t) => t.name === name))
      types.push({ name, index: free++, addresses: new Float64Array(0) })
  const store = {
    config: {
      types: types.map((t) => ({
        name: t.name,
        index: t.index,
        fields: projection.has(t.name) ? [...projection.get(t.name)!] : null,
      })),
    },
    structures: image.structures,
    types: types.map((t) => ({ index: t.index, addresses: [...t.addresses] })),
  }
  fs.writeFileSync(path.join(to, "store.json"), JSON.stringify(store))
  const rejected = new Set(planNames.slice(NAMES.length))
  fs.writeFileSync(
    path.join(to, "plans.json"),
    JSON.stringify(planNames.map((name, i) => ({ name, ir: plans[i], ok: !rejected.has(name) }))),
  )
  const pages = pagesOf()
  const fallbacks = expectedFallbacks()
  fs.writeFileSync(
    path.join(to, "pages.json"),
    JSON.stringify(
      pages.map((p, i) => ({
        path: p.path,
        plan: planNames.indexOf(p.q),
        vars: varsOf(plans[NAMES.indexOf(p.q)]!, p),
        // (null: the JS path reports errors – WASM must fall back)
        expect: want[i]!.errors
          ? null
          : {
              data: want[i]!.data,
              n: want[i]!.n.join("\n"),
              c: want[i]!.c.join("\n"),
            },
        mayFallback: fallbacks.has(p.path),
      })),
    ),
  )
}

/**
 * crate/tests/fixtures/values.json: node values encoded by msgpackr with the logfile store's
 * NODE_CODEC options and stored shared structures (more than 32 of them: two-byte record ids;
 * inline record definitions; every int width, fixint against 0x40, floats, -0, NaN, undefined,
 * Dates in all four forms, Sets, Maps, BigInts, references, bin, unicode, control characters,
 * U+2028, emoji, lone surrogates, array-index and __proto__ keys; str32 is tested in Rust). Each
 * case: the hex of a node record `{ v: value }` and the canonical JSON of what msgpackr decodes
 * (see `canonical`), which the Rust decoder must reproduce from its own encoding.
 */
function writeValuesFixture() {
  let shared: unknown[] = []
  const opts = {
    ...NODE_CODEC,
    getStructures: () => [...shared],
    saveStructures: (s: unknown[]) => {
      shared = s.slice(0, NODE_CODEC.maxSharedStructures)
      return true
    },
  }
  const codec = new Packr(opts as any)
  // (more than 32 shared structures: later records use two-byte ids)
  for (let i = 0; i < 40; i++) codec.pack({ [`warm${i}`]: i })
  // a codec that defines structures inline (d5 72) for keys starting with "own"
  const inline = new Packr({
    ...opts,
    shouldShareStructure: (keys: string[]) => !keys.some((k) => k.startsWith("own")),
  } as any)

  /** what the Rust test prints for a decoded value: JSON with markers for non-JSON values */
  const canonical = (v: unknown): unknown => {
    if (v === undefined) return { $undef: true }
    if (v === null || typeof v === "string" || typeof v === "boolean") return v
    if (typeof v === "number") {
      if (Number.isNaN(v)) return { $num: "NaN" }
      if (!Number.isFinite(v)) return { $num: v > 0 ? "Infinity" : "-Infinity" }
      if (Object.is(v, -0)) return { $num: "-0" }
      return v
    }
    if (v instanceof Date)
      return Number.isNaN(v.getTime()) ? { $unrend: true } : { $date: v.getTime() }
    if (Array.isArray(v)) return v.map(canonical)
    if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      const o: Record<string, unknown> = {}
      for (const k of Object.keys(v)) o[k] = canonical((v as any)[k])
      return o
    }
    return { $unrend: true }
  }

  const sameObject = { shared: 1 }
  const cases: Record<string, unknown> = {
    ints: [
      0,
      1,
      31,
      32,
      63,
      64,
      127,
      128,
      255,
      256,
      65535,
      65536,
      2 ** 31 - 1,
      2 ** 31,
      2 ** 32 - 1,
      2 ** 32,
      -1,
      -32,
      -33,
      -128,
      -129,
      -32768,
      -32769,
      -(2 ** 31),
      -(2 ** 31) - 1,
      2 ** 53,
      -(2 ** 53),
    ],
    floats: [
      1.5,
      -0.25,
      1e21,
      1e-7,
      0.1 + 0.2,
      -0,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_VALUE,
      Number.MIN_VALUE,
    ],
    undef: [undefined, null, true, false],
    dates: [
      new Date(0),
      new Date(1000),
      new Date(1500),
      new Date(Date.UTC(2015, 0, 1)),
      new Date(-1),
      new Date(-62198755200000),
      new Date(253402300800000),
      new Date(8.64e15),
      new Date("invalid"),
    ],
    strings: [
      "",
      "a",
      "é",
      "😀",
      "\u2028\u2029",
      "\u0000\u0001\u001f\u007f",
      'q"b\\s/',
      "\ud83d",
      "x\udc00y",
      "s".repeat(31),
      "s".repeat(32),
      "s".repeat(255),
      "s".repeat(256),
    ],
    nested: { a: { b: { c: [1, { d: 2 }] } }, e: [] },
    indexKeys: { b: 1, 2: "two", a: 3, 1: "one", 10: "ten", "01": "zero-one" },
    proto: JSON.parse('{"__proto__": 1, "x": 2}'),
    unrend: [
      new Set([1]),
      new Map([["a", 1]]),
      12n,
      /re/g,
      new Error("e"),
      new Uint8Array([1, 2]),
      Buffer.from([3]),
    ],
    sameObject: [sameObject, sameObject],
    many: Array.from({ length: 40 }, (_, i) => ({ [`m${i}`]: i, n: i })),
  }
  const single = new Set(["nested", "sameObject", "many", "indexKeys", "proto"])
  const items: Array<{ name: string; hex: string; expect: string | null }> = []
  for (const [name, value] of Object.entries(cases)) {
    const values = Array.isArray(value) && !single.has(name) ? value : [value]
    values.forEach((v, i) => {
      const bytes = codec.pack({ v })
      items.push({
        name: `${name}[${i}]`,
        hex: Buffer.from(bytes).toString("hex"),
        expect: JSON.stringify(canonical(codec.unpack(bytes).v)),
      })
    })
  }
  {
    // a cycle: the pointer back to its own target is unrenderable
    const c: Record<string, unknown> = { a: 1 }
    c.self = c
    items.push({
      name: "cycle",
      hex: Buffer.from(codec.pack({ v: c })).toString("hex"),
      expect: '{"a":1,"self":{"$unrend":true}}',
    })
  }
  // (the inline-definition codec last: it extends the shared list the other codec caches)
  {
    const v = [
      { own1: 1, own2: { q: 2 } },
      { own1: 3, own2: { q: 4 } },
    ]
    const bytes = inline.pack({ v })
    expect(Buffer.from(bytes).includes(Buffer.from([0xd5, 0x72])), "an inline definition").toBe(
      true,
    )
    items.push({
      name: "inline",
      hex: Buffer.from(bytes).toString("hex"),
      expect: JSON.stringify(canonical(new Packr(opts as any).unpack(bytes).v)),
    })
  }
  // (a node that is not a record: a decode error)
  items.push({ name: "notRecord", hex: "92c0c0", expect: null })
  fs.writeFileSync(
    path.join(fixtures, "values.json"),
    JSON.stringify({ structures: shared, cases: items }, null, 1),
  )
}
