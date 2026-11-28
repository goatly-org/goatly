#!/usr/bin/env node
// Smoke and parity test of crates/lg-data (dist/lg-data.wasm, `pnpm build:data` first):
//
// 1. sources a small benchmark-api-like site (Post / Author / Category with @link, @dateformat,
//    plus edge cases: missing and wrong-type links, duplicate and empty tags, Date objects,
//    non-canonical dates, unicode, a float Int, null objects, >32 record structures, a
//    non-projected type) into a little-gatsby LogFileDataStore and persists it;
// 2. loads it like a query worker, builds the real schema and runs every page with little-gatsby's
//    `runGraphQL` – the expected `resultJson` data and `serializeDependencies`;
// 3. builds the lg-data store from the same data file in one shared memory (hand-lowered plan IRs
//    of the five templates and variants), runs every page in WASM on the main thread and in two
//    worker threads attached to the same memory, and compares data bytes and n/c lists.
//
//   node test/data-smoke.mjs [--posts 600] [--dir <tmp>] [--keep] [--no-js] [--reuse]
//
//   --no-js   skip the JS expected results (WASM timings and memory at scale only)
//   --reuse   reuse the store of an earlier --keep run in --dir (no sourcing)
//   --lower   lower the queries with little-gatsby's wasm-data/lower.ts (checked against the
//             hand-lowered IRs below, and used for the run)
//
// Exit code 1 on any mismatch, an unexpected fallback or an unexpected plan rejection.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import {
  attachData,
  createDataHost,
  loadDataModule,
  projectionOf,
  storeInputs,
} from "../src/data.mjs"

if (!isMainThread) {
  // a query worker: attach, run the pages it is given, report the results
  const data = attachData(workerData.wd)
  const out = []
  const t = performance.now()
  for (let i = 0; i < workerData.pages.length; i += 64)
    out.push(...data.runBatch(workerData.pages.slice(i, i + 64)))
  const ms = performance.now() - t
  const heapMb = process.memoryUsage().heapUsed / 1048576
  const threadBytes = data.threadBytes()
  data.detach()
  parentPort.postMessage({ out, instantiateMs: data.instantiateMs, ms, heapMb, threadBytes })
  process.exit(0)
}

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1]
}
const POSTS = Number(option("--posts", 600))
const dir = option("--dir", path.join(os.tmpdir(), `lg-data-smoke-${process.pid}`))
const DIST = path.join(import.meta.dirname, "../../little-gatsby/dist")
const mod = (file) => import(pathToFileURL(path.join(DIST, "node", file)).href)

const module = loadDataModule()
if (!module) {
  console.log("lg-data smoke: dist/lg-data.wasm is missing – skipped (pnpm build:data)")
  process.exit(0)
}

const words =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua".split(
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
const QUERIES = {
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

// ---- the plan IRs (what wasm-data/lower.ts produces for the queries above) ----------------------
const shape = (nonNull = false, list) => ({ nonNull, list: list === undefined ? [] : [list] })
const leaf = (field, scalar, nonNull = false, list) => ({
  k: "leaf",
  field,
  scalar,
  shape: shape(nonNull, list),
})
const S = (field, nonNull = true) => [field, leaf(field, "String", nonNull)]
const program = [{ t: "MMMM" }, " ", { t: "DD" }, ", ", { t: "YYYY" }]
const dateFmt = (nonNull = true) => [
  "date",
  { k: "date", field: "date", program, shape: shape(nonNull) },
]
const link = (field, target, sel, list) => ({
  k: "link",
  field,
  target,
  sel,
  shape: shape(false, list),
})
const obj = (field, sel, nonNull = false, list) => ({
  k: "object",
  field,
  sel,
  shape: shape(nonNull, list),
})
const v = (name) => ({ var: name })
const lit = (x) => ({ lit: x })
const findMany = (o) => ({
  k: "findMany",
  type: "Post",
  connType: "PostConnection",
  filter: null,
  sort: [],
  skip: null,
  limit: null,
  ...o,
})
const desc = (f) => ({ path: [f], desc: true })
const asc = (f) => ({ path: [f], desc: false })
const nodes = (sel) => ["nodes", { nodes: sel }]
const IRS = {
  post: {
    vars: [{ name: "id", type: "String!" }],
    root: [
      [
        "post",
        {
          k: "findOne",
          type: "Post",
          id: v("id"),
          nonNull: false,
          sel: [
            S("body"),
            ["readingTime", leaf("readingTime", "Int", true)],
            S("title"),
            S("description"),
            dateFmt(),
            ["tags", leaf("tags", "String", true, true)],
            [
              "author",
              link("author", "Author", [
                S("name"),
                S("slug"),
                ["avatar", obj("avatar", [S("url")], true)],
              ]),
            ],
            ["categories", link("categories", "Category", [S("name"), S("slug")], true)],
            [
              "images",
              obj(
                "images",
                [
                  S("url"),
                  S("alt"),
                  ["width", leaf("width", "Int", true)],
                  ["height", leaf("height", "Int", true)],
                ],
                false,
                true,
              ),
            ],
            [
              "seo",
              obj("seo", [
                S("title"),
                S("description"),
                S("canonical"),
                ["noindex", leaf("noindex", "Boolean", true)],
              ]),
            ],
            [
              "related",
              link(
                "related",
                "Post",
                [
                  S("slug"),
                  S("title"),
                  S("excerpt"),
                  dateFmt(),
                  ["author", link("author", "Author", [S("name")])],
                ],
                true,
              ),
            ],
          ],
        },
      ],
    ],
  },
  list: {
    vars: [
      { name: "skip", type: "Int!" },
      { name: "limit", type: "Int!" },
    ],
    root: [
      [
        "allPost",
        findMany({
          sort: [desc("date")],
          skip: v("skip"),
          limit: v("limit"),
          sel: [
            nodes([
              S("excerpt"),
              S("slug"),
              S("title"),
              ["author", link("author", "Author", [S("name"), S("slug")])],
            ]),
          ],
        }),
      ],
    ],
  },
  tag: {
    vars: [{ name: "tag", type: "String!" }],
    root: [
      [
        "allPost",
        findMany({
          filter: { path: ["tags"], op: "in", value: { list: [v("tag")] } },
          sort: [desc("date")],
          limit: lit(50),
          sel: [["totalCount", "totalCount"], nodes([S("slug"), S("title")])],
        }),
      ],
    ],
  },
  author: {
    vars: [{ name: "id", type: "String!" }],
    root: [
      [
        "author",
        {
          k: "findOne",
          type: "Author",
          id: v("id"),
          nonNull: false,
          sel: [S("name"), S("bio"), ["avatar", obj("avatar", [S("url")], true)]],
        },
      ],
      [
        "allPost",
        findMany({
          filter: { link: "author", list: false, target: "Author", op: "eq", value: v("id") },
          sort: [desc("date")],
          limit: lit(50),
          sel: [
            ["totalCount", "totalCount"],
            nodes([S("slug"), S("title"), S("excerpt"), dateFmt()]),
          ],
        }),
      ],
    ],
  },
  category: {
    vars: [{ name: "id", type: "String!" }],
    root: [
      [
        "category",
        {
          k: "findOne",
          type: "Category",
          id: v("id"),
          nonNull: false,
          sel: [S("name"), S("description")],
        },
      ],
      [
        "allPost",
        findMany({
          filter: { link: "categories", list: true, target: "Category", op: "eq", value: v("id") },
          sort: [desc("date")],
          limit: lit(50),
          sel: [
            ["totalCount", "totalCount"],
            nodes([S("slug"), S("title"), ["author", link("author", "Author", [S("name")])]]),
          ],
        }),
      ],
    ],
  },
  aliases: {
    vars: [{ name: "id", type: "String!" }],
    root: [
      ["__typename", { k: "typename", name: "Query" }],
      [
        "p",
        {
          k: "findOne",
          type: "Post",
          id: v("id"),
          nonNull: false,
          sel: [
            ["__typename", { k: "typename", name: "Post" }],
            ["t", leaf("title", "String", true)],
            ["id", leaf("id", "ID", true)],
            ["when", leaf("updatedAt", "Date", true)],
            ["date", leaf("date", "Date", true)],
            ["tags", leaf("tags", "String", true, true)],
          ],
        },
      ],
      ["q", { k: "findOne", type: "Post", id: lit("nope"), nonNull: false, sel: [S("title")] }],
    ],
  },
  multiSort: {
    vars: [{ name: "skip", type: "Int!" }],
    root: [
      [
        "allPost",
        findMany({
          sort: [asc("readingTime"), desc("date")],
          skip: v("skip"),
          limit: lit(7),
          sel: [
            ["__typename", "typename"],
            ["totalCount", "totalCount"],
            nodes([
              ["postId", leaf("postId", "Int", true)],
              ["readingTime", leaf("readingTime", "Int", true)],
              ["updatedAt", leaf("updatedAt", "Date", true)],
            ]),
          ],
        }),
      ],
    ],
  },
  byUpdated: {
    vars: [],
    root: [
      [
        "allPost",
        findMany({
          sort: [desc("updatedAt")],
          limit: lit(5),
          sel: [nodes([S("slug"), ["updatedAt", leaf("updatedAt", "Date", true)]])],
        }),
      ],
    ],
  },
  unsortedEq: {
    vars: [{ name: "tag", type: "String" }],
    root: [
      [
        "allPost",
        findMany({
          filter: { path: ["tags"], op: "eq", value: v("tag") },
          sel: [["totalCount", "totalCount"], nodes([["postId", leaf("postId", "Int", true)]])],
        }),
      ],
    ],
  },
  tagsIn: {
    vars: [{ name: "tags", type: "[String!]" }],
    root: [
      [
        "allPost",
        findMany({
          filter: { path: ["tags"], op: "in", value: v("tags") },
          sort: [asc("date")],
          limit: lit(30),
          skip: lit(3),
          sel: [["totalCount", "totalCount"], nodes([S("slug")])],
        }),
      ],
    ],
  },
  byPostId: {
    vars: [{ name: "n", type: "Int!" }],
    root: [
      [
        "allPost",
        findMany({
          filter: { path: ["postId"], op: "eq", value: v("n") },
          sel: [nodes([S("slug"), ["author", link("author", "Author", [S("slug")])]])],
        }),
      ],
    ],
  },
  edges: {
    vars: [
      { name: "skip", type: "Int!" },
      { name: "limit", type: "Int!" },
    ],
    root: [
      [
        "allPost",
        findMany({
          sort: [desc("date")],
          skip: v("skip"),
          limit: v("limit"),
          sel: [["totalCount", "totalCount"], nodes([S("slug")])],
        }),
      ],
    ],
  },
  relatedTo: {
    vars: [{ name: "id", type: "String!" }],
    root: [
      [
        "allPost",
        findMany({
          filter: { link: "related", list: true, target: "Post", op: "eq", value: v("id") },
          sort: [desc("date")],
          limit: lit(3),
          sel: [["totalCount", "totalCount"], nodes([S("slug")])],
        }),
      ],
    ],
  },
  allAuthors: {
    vars: [],
    root: [
      [
        "allAuthor",
        {
          k: "findMany",
          type: "Author",
          connType: "AuthorConnection",
          filter: null,
          sort: [asc("name")],
          skip: null,
          limit: null,
          sel: [
            nodes([
              ["id", leaf("id", "ID", true)],
              S("slug"),
              ["updatedAt", leaf("updatedAt", "Date", true)],
            ]),
          ],
        },
      ],
    ],
  },
}
// plans that must be rejected at registration or finish (none of the pages use them)
const REJECTED = {
  mixedSort: {
    vars: [],
    root: [["allPost", findMany({ sort: [asc("mixed")], sel: [["totalCount", "totalCount"]] })]],
  },
  unrenderable: {
    vars: [],
    root: [["post", { k: "findOne", type: "Post", id: lit("x"), sel: [S("weird")] }]],
  },
  coldFilter: {
    vars: [],
    root: [
      [
        "allPost",
        findMany({
          filter: { path: ["body"], op: "eq", value: lit("x") },
          sel: [["totalCount", "totalCount"]],
        }),
      ],
    ],
  },
  badOp: { vars: [], root: [["x", { k: "frobnicate" }]] },
}

// ---- 1. source -----------------------------------------------------------------------------------
async function setup() {
  const { resetStore, store } = await mod("redux/index.js")
  const { setDataStore, LogFileDataStore } = await mod("datastore/index.js")
  const actions = await mod("actions/index.js")
  const { reporter } = await mod("reporter.js")
  const { clearQueryEngineCaches } = await mod("schema/query-engine.js")
  resetStore()
  reporter.silent = true
  store.dispatch({ type: "SET_SITE_FLATTENED_PLUGINS", payload: [] })
  const ds = new LogFileDataStore({ dir: path.join(dir, "store") })
  setDataStore(ds)
  actions.resetActionCaches()
  clearQueryEngineCaches()
  const plugin = { name: "bench", id: "bench", version: "1.0.0" }
  actions.getActionsForApi("createSchemaCustomization", plugin).createTypes(TYPES)
  return { ds, actions, plugin }
}

const { createNodeId } = await mod("utils/create-node-id.js")
// authors get UUID ids (createNodeId), posts and categories string ids (the id table's two kinds)
const authorId = (a) => createNodeId(`author-${a}`, "bench")
const postId = (i) => `post-${String(i).padStart(5, "0")}`
const categoryId = (c) => `category/${c}`
const AUTHORS = 12
const CATEGORIES = 6
const TAGS = 9

async function source() {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const { ds, actions, plugin } = await setup()
  const { createNode } = actions.getActionsForApi("sourceNodes", plugin)
  const { createContentDigest } = await mod("utils/content-digest.js")
  const base = Date.UTC(2015, 0, 1)
  const make = (type, id, data) =>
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
    let author = authorId((i * 5) % AUTHORS)
    if (i % 43 === 1) author = undefined
    if (i % 47 === 2) author = authorId(999) // (missing)
    if (i % 59 === 3) author = categoryId(1) // (wrong type)
    if (i === 77) author = "misc-1" // (a type without projection)
    const categories = [...new Set([i % CATEGORIES, (i * 7 + 3) % CATEGORIES])].map(categoryId)
    if (i % 37 === 4) categories.push(categoryId(42)) // (missing)
    if (i % 41 === 6) categories.push(authorId(0)) // (wrong type)
    const related = []
    for (const off of [1, 2, 3, 97])
      if ((i + off) % POSTS !== i) related.push(postId((i + off) % POSTS))
    if (i % 61 === 9) related.push("post-missing")
    const data = {
      postId: i,
      slug: `post-${i}`,
      title:
        i % 50 === 1
          ? `Post ${i}: "quotes" \\ back\tslash   sep \u0001 ctrl é 😀 \ud83d`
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
    }
    make("Post", postId(i), data)
  }
  await ds.ready()
  await ds.persist()
  ds.close?.()
}

// ---- 2. the expected results (little-gatsby's runGraphQL) ---------------------------------------
function pagesOf() {
  const pages = []
  const add = (q, path, context) => pages.push({ q, path, context })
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

async function loadOnly(pages) {
  const { ds } = await setup()
  if (!(await ds.load())) throw new Error("could not load the store")
  return { out: pages.map(() => ({ skip: true })), ds, jsMs: 0 }
}

async function expected(pages) {
  const { ds } = await setup()
  if (!(await ds.load())) throw new Error("could not load the store")
  const { buildSchema } = await mod("schema/index.js")
  const { runGraphQL } = await mod("query/graphql-runner.js")
  const { QueryDependencies } = await mod("query/dependencies.js")
  const { serializeDependencies } = await mod("build/incremental.js")
  const { nodeTypeOf } = await mod("datastore/index.js")
  await buildSchema()
  if (args.includes("--lower")) await lowerAll()
  const out = []
  const t = performance.now()
  for (const page of pages) {
    const deps = new QueryDependencies()
    const res = await runGraphQL(QUERIES[page.q], { ...page, ...page.context }, page.path, deps, {
      plainObjects: true,
    })
    const { n, c } = serializeDependencies(deps, nodeTypeOf)
    out.push({
      errors: res.errors?.map((e) => e.message),
      data: JSON.stringify(res.data),
      resultJson: JSON.stringify({ data: res.data, pageContext: page.context }),
      n,
      c,
    })
  }
  return { out, ds, jsMs: performance.now() - t }
}

/**
 * --lower: lowers QUERIES with little-gatsby's own lowering (wasm-data/lower.ts) and checks that
 * it produces the hand-lowered IRS; the run then uses the lowered plans.
 */
async function lowerAll() {
  const { lowerQuery } = await mod("wasm-data/lower.js")
  const { preparedDocument } = await mod("query/graphql-runner.js")
  const { getSchema } = await mod("schema/index.js")
  const schema = getSchema()
  const sorted = (x) =>
    Array.isArray(x)
      ? x.map(sorted)
      : x && typeof x === "object"
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, sorted(x[k])]),
          )
        : x
  let differ = 0
  for (const [name, query] of Object.entries(QUERIES)) {
    const prepared = preparedDocument(query, schema)
    const lowered = prepared.errors.length
      ? { unsupported: "errors" }
      : lowerQuery(schema, prepared.document)
    if (!lowered.ir) {
      console.error(`FAIL lower ${name}: ${lowered.unsupported}`)
      differ++
      continue
    }
    const a = JSON.stringify(sorted(lowered.ir))
    // (`"typename"` and `{ typename: connType }` are the same connection __typename)
    const b = JSON.stringify(sorted(IRS[name])).replaceAll(
      '["__typename","typename"]',
      '["__typename",{"typename":"PostConnection"}]',
    )
    if (a !== b) {
      let k = 0
      while (k < a.length && a[k] === b[k]) k++
      console.error(
        `FAIL lower ${name} differs at ${k}:\n   lowered: …${a.slice(Math.max(0, k - 80), k + 80)}\n   hand:    …${b.slice(Math.max(0, k - 80), k + 80)}`,
      )
      differ++
    }
    IRS[name] = lowered.ir
  }
  // queries the lowering must reject (they run in JS)
  const rejected = {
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
  for (const [name, query] of Object.entries(rejected)) {
    const prepared = preparedDocument(query, schema)
    if (prepared.errors.length) {
      console.error(`FAIL lower ${name}: invalid query: ${prepared.errors[0].message}`)
      differ++
      continue
    }
    const lowered = lowerQuery(schema, prepared.document)
    if (lowered.ir) {
      console.error(`FAIL lower ${name}: should be unsupported`)
      differ++
    }
  }
  if (differ) {
    console.error(`lg-data smoke: the lowering differs for ${differ} queries`)
    process.exit(1)
  }
  console.log(
    `  lowering: ${Object.keys(QUERIES).length} queries as hand-lowered, ${Object.keys(rejected).length} unsupported as expected`,
  )
}

// ---- 3. WASM -----------------------------------------------------------------------------------
function varsOf(ir, page) {
  const all = { ...page, ...page.context }
  const v = {}
  for (const d of ir.vars) if (all[d.name] !== undefined) v[d.name] = all[d.name]
  return JSON.stringify(v)
}

const resultJsonOf = (data, page) =>
  page.context === undefined
    ? `{"data":${data}}`
    : `{"data":${data},"pageContext":${JSON.stringify(page.context)}}`

async function main() {
  const t0 = performance.now()
  if (!args.includes("--reuse")) await source()
  const pages = pagesOf()
  const noJs = args.includes("--no-js")
  const { out: want, ds, jsMs } = noJs ? await loadOnly(pages) : await expected(pages)
  const tExpected = performance.now()

  const inputs = storeInputs(ds)
  const names = Object.keys(IRS)
  const rejectNames = Object.keys(REJECTED)
  const plans = [...names.map((n) => IRS[n]), ...rejectNames.map((n) => REJECTED[n])]
  const fixture = option("--write-fixture")
  if (fixture) writeFixture(fixture, inputs, plans, [...names, ...rejectNames], pages, want)
  const host = createDataHost({ module, dataPath: inputs.dataPath })
  const {
    stats,
    planIds,
    ms: buildMs,
  } = host.build({ types: inputs.types, structures: inputs.structures, plans })
  let failures = 0
  const fail = (...m) => {
    failures++
    if (failures <= 25) console.error("FAIL", ...m)
  }
  names.forEach((n, i) => {
    if (planIds[i] < 0) fail(`plan ${n} rejected: ${stats.plans[i].reason}`)
  })
  rejectNames.forEach((n, j) => {
    const i = names.length + j
    if (planIds[i] >= 0) fail(`plan ${n} should have been rejected`)
    else console.log(`  rejected as expected: ${n}: ${stats.plans[i].reason}`)
  })

  const batch = pages.map((p) => {
    const ir = IRS[p.q]
    return { planId: planIds[names.indexOf(p.q)], vars: varsOf(ir, p) }
  })
  const compare = (got, label) => {
    let ok = 0
    let fallbacks = 0
    const reasons = {}
    got.forEach((g, i) => {
      const page = pages[i]
      const w = want[i]
      if (w.skip) {
        if (g.status !== 0) {
          fallbacks++
          reasons[g.reason] = (reasons[g.reason] ?? 0) + 1
        } else ok++
        return
      }
      if (g.status !== 0) {
        fallbacks++
        reasons[g.reason] = (reasons[g.reason] ?? 0) + 1
        // a fallback is fine where the JS path reports an error or a page we expect to fall back
        if (!w.errors && !EXPECTED_FALLBACK.has(page.path))
          fail(label, page.path, `unexpected fallback (${g.reason})`)
        return
      }
      if (w.errors)
        return fail(label, page.path, `ok in WASM, errors in JS: ${w.errors.join("; ")}`)
      const json = resultJsonOf(g.data, page)
      if (json !== w.resultJson) {
        let k = 0
        while (k < json.length && json[k] === w.resultJson[k]) k++
        return fail(
          label,
          page.path,
          `data differs at ${k}:\n   wasm: …${json.slice(Math.max(0, k - 60), k + 80)}\n   js:   …${w.resultJson.slice(Math.max(0, k - 60), k + 80)}`,
        )
      }
      if (JSON.stringify(g.n) !== JSON.stringify(w.n))
        return fail(
          label,
          page.path,
          `n differs:\n   wasm ${JSON.stringify(g.n).slice(0, 300)}\n   js   ${JSON.stringify(w.n).slice(0, 300)}`,
        )
      if (JSON.stringify(g.c) !== JSON.stringify(w.c))
        return fail(
          label,
          page.path,
          `c differs: wasm ${JSON.stringify(g.c)} js ${JSON.stringify(w.c)}`,
        )
      ok++
    })
    console.log(
      `  ${label}: ${ok} ${want[0]?.skip ? "ok (not compared: --no-js)" : "identical"}, ${fallbacks} fallbacks ${JSON.stringify(reasons)}`,
    )
  }
  // main thread
  const tRun = performance.now()
  const got = []
  for (let i = 0; i < batch.length; i += 64) got.push(...host.runBatch(batch.slice(i, i + 64)))
  const runMs = performance.now() - tRun
  compare(got, "main thread")
  // two workers on the same memory, half the pages each
  const half = Math.ceil(batch.length / 2)
  const parts = [batch.slice(0, half), batch.slice(half)]
  const wds = parts.map((_, slot) => host.workerData(slot))
  const results = await Promise.all(
    parts.map(
      (part, slot) =>
        new Promise((resolve, reject) => {
          const w = new Worker(import.meta.filename, { workerData: { wd: wds[slot], pages: part } })
          w.once("message", resolve)
          w.once("error", reject)
        }),
    ),
  )
  wds.forEach((d) => host.releaseWorker(d))
  compare([...results[0].out, ...results[1].out], "2 workers")
  console.log(
    `  workers: ${results.map((r) => `${r.ms.toFixed(0)} ms (${((r.ms * 1000) / r.out.length).toFixed(1)} µs/page, instantiate ${r.instantiateMs.toFixed(1)} ms, heap ${r.heapMb.toFixed(0)} MB, private wasm ${(r.threadBytes / 1048576).toFixed(1)} MB)`).join(", ")}`,
  )
  host.close()

  const post = stats.types.find((t) => t.name === "Post")
  console.log(
    `lg-data smoke: ${pages.length} pages, ${stats.nodes} nodes; build ${buildMs.toFixed(0)} ms ` +
      `(read ${stats.ms.read.toFixed(1)}, decode ${stats.ms.decode.toFixed(1)}, index ${stats.ms.index.toFixed(1)}); ` +
      `wasm run ${runMs.toFixed(0)} ms (main thread, ${((runMs * 1000) / pages.length).toFixed(1)} µs/page); ` +
      `js runGraphQL+stringify+deps ${jsMs.toFixed(0)} ms (${((jsMs * 1000) / pages.length).toFixed(1)} µs/page); ` +
      `sourcing+schema ${(tExpected - t0 - jsMs).toFixed(0)} ms; ` +
      `Post cold ${JSON.stringify(post.cold)} unrenderable ${JSON.stringify(post.unrenderable)}; ` +
      `shared memory ${(host.committedBytes() / 1048576).toFixed(0)} MB, store bytes ${JSON.stringify(stats.bytes)}`,
  )
  if (!args.includes("--keep")) fs.rmSync(dir, { recursive: true, force: true })
  if (failures) {
    console.error(`lg-data smoke: ${failures} failures`)
    process.exit(1)
  }
  console.log("lg-data smoke: OK")
  process.exit(0)
}

/** the Rust site test's inputs (crates/lg-data/tests/fixtures/site) */
function writeFixture(to, inputs, plans, planNames, pages, want) {
  fs.rmSync(to, { recursive: true, force: true })
  fs.mkdirSync(to, { recursive: true })
  fs.copyFileSync(inputs.dataPath, path.join(to, "data.bin"))
  const projection = projectionOf(plans)
  const config = {
    types: inputs.types.map((t) => ({
      name: t.name,
      index: t.index,
      fields: projection.has(t.name) ? [...projection.get(t.name)] : null,
    })),
  }
  const store = {
    config,
    structures: inputs.structures,
    types: inputs.types.map((t) => ({ index: t.index, addresses: [...t.addresses] })),
  }
  fs.writeFileSync(path.join(to, "store.json"), JSON.stringify(store))
  const rejected = new Set(Object.keys(REJECTED))
  fs.writeFileSync(
    path.join(to, "plans.json"),
    JSON.stringify(planNames.map((name, i) => ({ name, ir: plans[i], ok: !rejected.has(name) }))),
  )
  const pagesOut = pages.map((p, i) => ({
    path: p.path,
    plan: planNames.indexOf(p.q),
    vars: varsOf(IRS[p.q], p),
    // (null: the JS path reports errors – WASM must fall back)
    expect: want[i].errors
      ? null
      : { data: want[i].data, n: want[i].n.join("\n"), c: want[i].c.join("\n") },
    mayFallback: EXPECTED_FALLBACK.has(p.path),
  }))
  fs.writeFileSync(path.join(to, "pages.json"), JSON.stringify(pagesOut))
  console.log(`  fixture written to ${to} (${pages.length} pages)`)
}

// pages whose WASM fallback is by design (the JS path renders them without an error)
const EXPECTED_FALLBACK = new Set([
  "/posts/post-41/", // a non-canonical date (@dateformat): dayjs path
])
// …and the pages that read post 41's formatted date (related lists, author pages)
for (let i = 0; i < POSTS; i++) {
  for (const off of [1, 2, 3, 97])
    if ((i + off) % POSTS === 41) EXPECTED_FALLBACK.add(`/posts/post-${i}/`)
}
EXPECTED_FALLBACK.add(`/authors/author-${(41 * 5) % AUTHORS}/`)

await main()
