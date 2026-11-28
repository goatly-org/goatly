#!/usr/bin/env node
// Parity of lg-columns (src/columns.mjs) with the real TS query engine (packages/little-gatsby/dist:
// runQueryIds + paginateIds slicing, resolvers.ts distinct/min/max/sum) on the same nodes:
//   node --expose-gc bench/columns-parity.mjs [--posts 5000] [--cases 10000] [--seed 1]
// A: the benchmark-api queries on API-shaped posts (list pages, tag pages, distinct(tags), the
//    createPages allPost) plus a few more raw filters/sorts; every case must be supported.
// B: randomized cases over null/undefined/NaN, empty/nested arrays, booleans, numbers vs numeric
//    strings, astral and U+E000-U+FFFF strings, duplicate keys (ties), ISO dates with offsets,
//    missing nested objects, Dates (opaque). A case is either equal (totalCount and ids in
//    order) or reported as fallback; any difference fails.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { opt } from "./lib.mjs"
import { apiNodeStream, rng } from "./node-index-data.mjs"
import {
  tsSite,
  tsQuery,
  tsDistinct,
  tsAggregate,
  schemaPaths,
  engine,
  API_TYPES,
} from "./columns-ts.mjs"
import { SlimRowWriter, WasmColumns, FALLBACK } from "../src/columns.mjs"

const POSTS = Number(opt("--posts", 5000))
const CASES = Number(opt("--cases", 10000))
const SEED = Number(opt("--seed", 1))
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-columns-parity-"))
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }))
let dirs = 0

/** both sides from one node stream: the TS store and the slim row file + per-type ordinals */
async function sites(nodes, types) {
  const dir = path.join(root, `s${dirs++}`)
  fs.mkdirSync(dir)
  const slimFile = path.join(dir, "slim.bin")
  const writer = new SlimRowWriter(slimFile)
  const byType = new Map()
  let ordinal = 0
  const { schema, ds } = await tsSite(nodes, {
    dir: path.join(dir, "store"),
    types,
    onNode(node) {
      const o = ordinal++
      writer.add(o, node)
      let t = byType.get(node.internal.type)
      if (!t) byType.set(node.internal.type, (t = { ords: [], ids: [] }))
      t.ords.push(o)
      t.ids.push(node.id)
    },
  })
  writer.close()
  const cols = new WasmColumns({ slimFile })
  for (const [type, t] of byType) {
    const ids = ds.getNodeIdsByType(type)
    if (ids.length !== t.ids.length || ids.some((id, i) => id !== t.ids[i]))
      throw new Error(`insertion order of ${type} differs`)
    cols.setType(type, Uint32Array.from(t.ords), ids)
  }
  return { schema, ds, cols }
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
const fmt = (v) =>
  JSON.stringify(v, (_, x) => (Number.isNaN(x) ? "NaN" : x === undefined ? "undefined" : x))

const stats = { equal: 0, fallback: 0, differ: 0 }
function check(label, ts, wasm, failures) {
  if (wasm === undefined) {
    stats.fallback++
    return "fallback"
  }
  const ok = Array.isArray(ts)
    ? Array.isArray(wasm) && same(ts, wasm)
    : typeof ts === "object" && ts !== null
      ? ts.totalCount === wasm.totalCount && same(ts.ids, wasm.ids)
      : Object.is(ts, wasm) || ts === wasm
  if (ok) stats.equal++
  else {
    stats.differ++
    failures.push({
      label,
      ts: Array.isArray(ts) || ts?.ids ? fmt(ts).slice(0, 400) : ts,
      wasm: fmt(wasm).slice(0, 400),
    })
  }
  return ok ? "equal" : "differ"
}

// ---- A: the benchmark-api queries --------------------------------------------------------------
async function partA() {
  const failures = []
  const { schema, cols } = await sites(apiNodeStream(POSTS), API_TYPES)
  const paths = schemaPaths(schema, "Post")
  const byDate = engine.normalizeSort({ date: "DESC" })
  const run = async (label, filter, sortArg, skip = 0, limit) => {
    const sorts = engine.normalizeSort(sortArg)
    const ts = await tsQuery(schema, "Post", filter, sortArg, skip, limit)
    const h = cols.planFor("Post", filter, sorts, paths)
    const r = check(label, ts, cols.queryIds(h, skip, limit), failures)
    if (r === "fallback") failures.push({ label, error: "unexpected fallback" })
  }
  const pages = Math.ceil(POSTS / 20)
  for (let i = 0; i < pages; i++)
    await run(`list page ${i + 1}`, undefined, { date: "DESC" }, i * 20, 20)
  // createPages: allPost(sort: { date: DESC }) { nodes { id slug } }
  await run("createPages allPost", undefined, { date: "DESC" })
  const tags = await tsDistinct(schema, "Post", undefined, undefined, { tags: "SELECT" })
  const h = cols.planFor("Post", undefined, [], paths)
  check("distinct(tags)", tags, cols.distinct(h, ["tags"], 0, undefined, paths), failures)
  for (const tag of tags) await run(`tag ${tag}`, { tags: { in: [tag] } }, { date: "DESC" }, 0, 50)
  // more raw shapes
  await run("slug eq", { slug: { eq: "post-77" } }, undefined)
  await run(
    "readingTime gt + sort",
    { readingTime: { gt: 3 } },
    [{ readingTime: "ASC" }, { title: "DESC" }],
    5,
    30,
  )
  await run("tags nin", { tags: { nin: ["tag-1", "tag-2"] } }, { slug: "ASC" }, 0, 10)
  await run(
    "date range",
    { date: { gte: "2016-01-01T00:00:00.000Z", lt: "2017-01-01" } },
    { date: "ASC" },
  )
  await run("id ne", { id: { ne: "nope" } }, { date: "DESC" }, 0, 3)
  await run(
    "tags eq + slug ne",
    { tags: { eq: "tag-3" }, slug: { ne: "post-3" } },
    { title: "ASC" },
  )
  await run("title in", { title: { in: [] } }, undefined)
  for (const kind of ["min", "max", "sum"]) {
    const ts = await tsAggregate(
      schema,
      "Post",
      undefined,
      undefined,
      { readingTime: "SELECT" },
      kind,
    )
    check(
      `${kind}(readingTime)`,
      ts,
      cols.aggregate(h, ["readingTime"], kind, 0, undefined, paths),
      failures,
    )
  }
  // other types: no filter/sort (lazyIds)
  for (const type of ["Author", "Category"]) {
    const ts = await tsQuery(schema, type, undefined, [], 0, undefined)
    check(
      `all${type}`,
      ts,
      cols.queryIds(cols.planFor(type, undefined, [], schemaPaths(schema, type)), 0, undefined),
      failures,
    )
  }
  return failures
}

// ---- C: resolver-backed fields, updates and deletes -------------------------------------------
// Posts with the large profile's @link references (author, categories) and an @proxy field: the
// author/category template queries and anything on those paths must be equal or fall back
// (the kernels see only stored values; TS materializes resolvers). Then nodes are updated
// (a later slim row of the same ordinal), deleted and added, and the queries re-checked.
const C_TYPES = API_TYPES.replace(
  "seo: PostSeo",
  'seo: PostSeo\n    alias: String @proxy(from: "slug")',
)

async function partC() {
  const failures = []
  const authorIds = []
  const catIds = []
  const dir = path.join(root, `s${dirs++}`)
  fs.mkdirSync(dir)
  const slimFile = path.join(dir, "slim.bin")
  let writer = new SlimRowWriter(slimFile)
  const ordOf = new Map()
  let ordinal = 0
  async function* nodes() {
    for await (const n of apiNodeStream(Math.min(POSTS, 3000))) {
      if (n.internal.type === "Author") authorIds.push(n.id)
      if (n.internal.type === "Category") catIds.push(n.id)
      if (n.internal.type === "Post") {
        n.author = authorIds[n.postId % authorIds.length]
        n.categories = [catIds[n.postId % catIds.length], catIds[(n.postId * 7) % catIds.length]]
      }
      yield n
    }
  }
  const { schema, ds } = await tsSite(nodes(), {
    dir: path.join(dir, "store"),
    types: C_TYPES,
    onNode(node) {
      const o = ordinal++
      writer.add(o, node)
      ordOf.set(node.id, o)
    },
  })
  writer.close()
  const paths = schemaPaths(schema, "Post")
  let cols
  const reload = () => {
    cols = new WasmColumns({ slimFile })
    const ids = ds.getNodeIdsByType("Post")
    cols.setType(
      "Post",
      Uint32Array.from(ids, (id) => ordOf.get(id)),
      ids,
    )
  }
  reload()
  const shapes = () => [
    ["author page", { author: { id: { eq: authorIds[3] } } }, { date: "DESC" }, 0, 50],
    ["author slug", { author: { slug: { eq: "author-3" } } }, undefined, 0, 10],
    ["sort author.name", undefined, [{ author: { name: "ASC" } }, { date: "DESC" }], 0, 20],
    [
      "category page",
      { categories: { elemMatch: { id: { eq: catIds[2] } } } },
      { date: "DESC" },
      0,
      50,
    ],
    ["categories.id", { categories: { id: { eq: catIds[2] } } }, undefined, 0, 20],
    ["proxy eq", { alias: { eq: "post-5" } }, undefined, 0, 5],
    ["proxy sort", undefined, { alias: "DESC" }, 0, 20],
    ["list", undefined, { date: "DESC" }, 40, 20],
    ["list all", undefined, { date: "DESC" }, 0, undefined],
    ["tag", { tags: { in: ["tag-1"] } }, { date: "DESC" }, 0, 50],
    ["tags eq + title sort", { tags: { eq: "tag-2" } }, [{ title: "ASC" }, { date: "ASC" }], 3, 30],
    ["readingTime range", { readingTime: { gte: 3, lt: 7 } }, [{ readingTime: "DESC" }], 0, 100],
    ["slug ne", { slug: { ne: "post-9" } }, { slug: "ASC" }, 0, 25],
  ]
  const run = async (phase) => {
    let fallbacks = 0
    for (const [label, filter, sortArg, skip, limit] of shapes()) {
      const ts = await tsQuery(schema, "Post", filter, sortArg, skip, limit)
      const h = cols.planFor("Post", filter, engine.normalizeSort(sortArg), paths)
      if (
        check(
          `${phase} ${label}`,
          ts,
          h === FALLBACK ? undefined : cols.queryIds(h, skip, limit),
          failures,
        ) === "fallback"
      )
        fallbacks++
    }
    const all = cols.planFor("Post", undefined, [], paths)
    for (const field of [
      { alias: "SELECT" },
      { author: "SELECT" },
      { categories: "SELECT" },
      { tags: "SELECT" },
      { title: "SELECT" },
    ]) {
      const fpath = engine.fieldSelectorToPath(field).split(".")
      const ts = await tsDistinct(schema, "Post", undefined, undefined, field)
      if (
        check(
          `${phase} distinct ${fpath}`,
          ts,
          cols.distinct(all, fpath, 0, undefined, paths),
          failures,
        ) === "fallback"
      )
        fallbacks++
    }
    for (const kind of ["min", "max", "sum"]) {
      const ts = await tsAggregate(
        schema,
        "Post",
        { tags: { in: ["tag-3"] } },
        undefined,
        { readingTime: "SELECT" },
        kind,
      )
      const h = cols.planFor("Post", { tags: { in: ["tag-3"] } }, [], paths)
      check(
        `${phase} ${kind}(readingTime)`,
        ts,
        cols.aggregate(h, ["readingTime"], kind, 0, undefined, paths),
        failures,
      )
    }
    return fallbacks
  }
  const before = await run("C initial")
  // updates (same ordinal, later row wins), deletes, additions
  const random = rng(SEED * 31)
  const ids = [...ds.getNodeIdsByType("Post")]
  writer = new SlimRowWriter(slimFile, { append: true })
  let updated = 0
  let deleted = 0
  let added = 0
  for (const id of ids) {
    const r = random()
    if (r < 0.1) {
      const node = structuredClone(ds.getNode(id))
      node.date = r < 0.05 ? "2030-01-01T00:00:00.000Z" : node.date
      node.title = r < 0.03 ? "" : `${node.title} \u{1F600}`
      node.tags = r < 0.02 ? [] : [...node.tags, "tag-1"]
      node.readingTime = r < 0.04 ? node.readingTime + 100 : node.readingTime
      node.internal = { ...node.internal, contentDigest: `${node.internal.contentDigest}-u` }
      delete node.internal.counter
      ds.setNode(node)
      writer.add(ordOf.get(id), node)
      updated++
    } else if (r < 0.15) {
      ds.deleteNode(ds.getNode(id))
      deleted++
    }
  }
  for (let i = 0; i < 50; i++) {
    const node = structuredClone(ds.getNode(ds.getNodeIdsByType("Post")[i]))
    node.id = `added-${i}`
    node.slug = `added-${i}`
    node.date = i % 2 ? node.date : "2000-01-01T00:00:00.000Z"
    node.internal = { ...node.internal, contentDigest: `added-${i}` }
    delete node.internal.counter
    ds.setNode(node)
    const o = ordinal++
    writer.add(o, node)
    ordOf.set(node.id, o)
    added++
  }
  writer.close()
  await ds.flush?.()
  engine.clearQueryEngineCaches()
  reload()
  const after = await run("C after changes")
  console.log(
    `C (resolver fields + ${updated} updated / ${deleted} deleted / ${added} added posts): fallbacks ${before} before, ${after} after`,
  )
  return failures
}

// ---- B: randomized cases --------------------------------------------------------------------------
const FUZZ_TYPES = `${API_TYPES}\n type Fuzz implements Node @dontInfer { unusedField: String }`
const STRINGS = [
  "",
  "a",
  "b",
  "B",
  "ab",
  "é",
  "\u{E000}",
  "\u{FFFD}",
  "\u{1F600}x",
  "\u{10000}",
  "1",
  "10",
  "2",
  " 2 ",
  "0x10",
  "-1.5e1",
  "abc",
  "2020-01-01T00:00:00+02:00",
  "2020-01-01T00:00:00Z",
  "2019-12-31T23:00:00.000Z",
  "2020-01-01",
]
const NUMBERS = [0, 1, -1, 2.5, 10, 2, 100, 1e21, 0.1, -0.5]
const JSONS = [...STRINGS, ...NUMBERS, true, false, null]

function fuzzData(random, n) {
  const pick = (a) => a[Math.floor(random() * a.length)]
  const scalar = (pools) => pick(pick(pools))
  // (per data set: the pools each field draws from – some homogeneous columns, some wild)
  const strs = [STRINGS, [null], STRINGS]
  const nums = [NUMBERS, [null, NaN, true, false]]
  const wild = [STRINGS, NUMBERS, [null, NaN, true, false]]
  const arrays = () =>
    pick([
      [],
      [pick(STRINGS)],
      [pick(STRINGS), pick(STRINGS)],
      random() < 0.5 ? [pick(NUMBERS), pick(NUMBERS)] : [null],
      random() < 0.3 ? [[pick(STRINGS)]] : [pick(STRINGS), pick(STRINGS), pick(STRINGS)],
      random() < 0.2 ? [{ x: pick(STRINGS) }] : [true, pick(NUMBERS)],
    ])
  const fieldPools = {
    a: pick([strs, nums, wild]),
    b: pick([strs, nums, wild]),
    s: strs,
    num: nums,
  }
  const arrMode = pick(["strings", "mixed"])
  const nMode = pick(["objects", "mixed"])
  const nodes = []
  for (let i = 0; i < n; i++) {
    const fields = {}
    for (const [k, pools] of Object.entries(fieldPools))
      if (random() < 0.9) fields[k] = scalar(pools)
    if (random() < 0.9)
      fields.arr =
        arrMode === "strings"
          ? [pick(STRINGS), pick(STRINGS)].slice(0, Math.floor(random() * 3))
          : arrays()
    const nr = random()
    if (nr < 0.6)
      fields.n = {
        x: scalar(nMode === "objects" ? [STRINGS] : wild),
        ...(random() < 0.5 ? { y: scalar([NUMBERS]) } : {}),
      }
    else if (nr < 0.7) fields.n = null
    else if (nr < 0.75 && nMode === "mixed") fields.n = pick([5, true, [{ x: "a" }], "str"])
    else if (nr < 0.8) fields.n = {}
    if (random() < 0.003) fields.d = new Date(Math.floor(random() * 1e12))
    nodes.push({
      ...fields,
      id: `f${i}`,
      parent: null,
      children: [],
      internal: { type: "Fuzz", contentDigest: `d${i}`, owner: "fuzz" },
    })
  }
  return nodes
}

function fuzzQuery(random) {
  const pick = (a) => a[Math.floor(random() * a.length)]
  const paths = ["a", "b", "s", "num", "arr", "n.x", "n.y", "n", "id", "d", "missing"]
  const ops = ["eq", "ne", "in", "nin", "gt", "gte", "lt", "lte"]
  const filter = {}
  const leaves = Math.floor(random() * 3)
  for (let l = 0; l < leaves; l++) {
    const p = pick(paths).split(".")
    const opsObj = {}
    const nops = random() < 0.85 ? 1 : 2
    for (let k = 0; k < nops; k++) {
      const op = random() < 0.01 ? "regex" : pick(ops)
      opsObj[op] =
        op === "in" || op === "nin"
          ? Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(JSONS))
          : op === "regex"
            ? "/a/"
            : pick(JSONS)
    }
    const isOps = (o) => Object.keys(o).some((k) => ops.includes(k) || k === "regex")
    let target = filter
    for (const seg of p.slice(0, -1)) {
      if (target[seg] && isOps(target[seg])) target = undefined
      if (!target) break
      target = target[seg] ??= {}
    }
    if (target) target[p.at(-1)] = opsObj
  }
  // (Gatsby 5 sort args: [{ n: { x: "DESC" } }, { a: "ASC" }])
  const sort = []
  const nsorts = random() < 0.3 ? 0 : random() < 0.75 ? 1 : 2
  for (let k = 0; k < nsorts; k++) {
    const p = pick(paths).split(".")
    let s = random() < 0.5 ? "ASC" : "DESC"
    for (const seg of p.reverse()) s = { [seg]: s }
    sort.push(s)
  }
  const skip = random() < 0.5 ? 0 : Math.floor(random() * 50)
  const limit = random() < 0.4 ? undefined : 1 + Math.floor(random() * 40)
  return {
    filter: Object.keys(filter).length ? filter : undefined,
    sort: sort.length ? sort : undefined,
    skip,
    limit,
  }
}

async function partB() {
  const failures = []
  const random = rng(SEED * 7919)
  const sets = 10
  const perSet = Math.ceil(CASES / sets)
  const nodesPerSet = 600
  for (let s = 0; s < sets; s++) {
    const nodes = fuzzData(random, nodesPerSet)
    const { schema, cols } = await sites(nodes, FUZZ_TYPES)
    const paths = schemaPaths(schema, "Fuzz")
    for (let c = 0; c < perSet; c++) {
      const q = fuzzQuery(random)
      const label = `set ${s} case ${c}: ${fmt(q)}`
      const ts = await tsQuery(schema, "Fuzz", q.filter, q.sort, q.skip, q.limit)
      const h = cols.planFor("Fuzz", q.filter, engine.normalizeSort(q.sort), paths)
      check(label, ts, h === FALLBACK ? undefined : cols.queryIds(h, q.skip, q.limit), failures)
      if (c % 10 === 0) {
        const field =
          random() < 0.5
            ? { arr: "SELECT" }
            : random() < 0.5
              ? { n: { x: "SELECT" } }
              : { [["a", "b", "s", "num"][c % 4]]: "SELECT" }
        const fpath = engine.fieldSelectorToPath(field).split(".")
        let tsd
        try {
          tsd = await tsDistinct(schema, "Fuzz", q.filter, q.sort, field, q.skip, q.limit)
        } catch (e) {
          tsd = `throws ${e.message}`
        }
        const wd = h === FALLBACK ? undefined : cols.distinct(h, fpath, q.skip, q.limit, paths)
        if (typeof tsd === "string") {
          if (wd !== undefined)
            failures.push({ label: `distinct ${label}`, ts: tsd, wasm: fmt(wd) })
        } else check(`distinct ${fmt(field)} ${label}`, tsd, wd, failures)
        const kind = ["min", "max", "sum"][c % 3]
        let tsa
        try {
          tsa = await tsAggregate(schema, "Fuzz", q.filter, q.sort, field, kind, q.skip, q.limit)
        } catch (e) {
          tsa = `throws ${e.message}`
        }
        const wa =
          h === FALLBACK ? undefined : cols.aggregate(h, fpath, kind, q.skip, q.limit, paths)
        if (typeof tsa === "string") {
          if (wa !== undefined) failures.push({ label: `${kind} ${label}`, ts: tsa, wasm: fmt(wa) })
        } else check(`${kind} ${fmt(field)} ${label}`, tsa, wa, failures)
      }
    }
    engine.clearQueryEngineCaches()
  }
  return failures
}

const t0 = performance.now()
const a = await partA()
const aStats = { ...stats }
console.log(
  `A (benchmark-api queries, ${POSTS} posts): ${aStats.equal} equal, ${aStats.fallback} fallback, ${aStats.differ} differ`,
)
for (const f of a.slice(0, 10)) console.log("  FAIL", f)
Object.assign(stats, { equal: 0, fallback: 0, differ: 0 })
const c = await partC()
const cStats = { ...stats }
console.log(`C: ${cStats.equal} equal, ${cStats.fallback} fallback, ${cStats.differ} differ`)
for (const f of c.slice(0, 10)) console.log("  FAIL", f)
Object.assign(stats, { equal: 0, fallback: 0, differ: 0 })
const b = await partB()
console.log(
  `B (randomized, ${CASES} query cases + distinct/aggregates): ${stats.equal} equal, ${stats.fallback} fallback, ${stats.differ} differ`,
)
for (const f of b.slice(0, 10)) console.log("  FAIL", f)
console.log(`(${((performance.now() - t0) / 1000).toFixed(1)} s)`)
const out = path.join(import.meta.dirname, "results", "columns-parity.json")
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(
  out,
  JSON.stringify(
    {
      posts: POSTS,
      cases: CASES,
      seed: SEED,
      a: aStats,
      c: cStats,
      b: { ...stats },
      failures: [...a, ...c, ...b].slice(0, 50),
    },
    null,
    1,
  ),
)
process.exitCode = a.length || b.length || c.length ? 1 : 0
