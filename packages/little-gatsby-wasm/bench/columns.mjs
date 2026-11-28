#!/usr/bin/env node
// Microbenchmark of lg-columns (src/columns.mjs) vs the real TS query engine (lazy path of
// packages/little-gatsby/dist/node/schema/query-engine.js on a LogFileDataStore) on API-shaped
// nodes (bench/node-index-data.mjs: small-profile posts + authors/categories) at 100k/200k/400k
// pages:
//   node --expose-gc bench/columns.mjs [--n 100000,200000,400000] [--runs 3]
// Every run starts both sides cold (TS: clearQueryEngineCaches; WASM: a fresh instance) and then
// does what a query worker does with the API site's queries:
//  1 setup: the first list query (allPost sort date DESC, limit 20) and the first tag query (tags
//    in [tag] + sort date DESC, limit 50). TS: slimSetOf + lazyViews({date}) + lazyViews({tags,
//    date}) + sortOrder + listCandidates; WASM: getNodeIdsByType + setType + plans + one pass over
//    the slim row file (date + tags columns) + permutation + postings. Time, and memory after gc:
//    TS heapUsed delta vs WASM JS heap delta + lg_bytes_in_use (and committed).
//  2 the other list pages (20 per page) and all tag pages: µs per query including the shim (plan
//    lookup by result key, run, ordinal → id mapping)
//  3 allPost { distinct(field: { tags: SELECT }) } over all posts: TS runQueryIds + paginateIds +
//    resolvers.ts distinct vs WASM distinct
//  4 slim-row encode overhead per node during sourcing (the extra msgpackr pack + write) next to
//    LogFileDataStore.setNode of the same nodes, and slim-row bytes per node
//  5 the image a worker would load instead of 1: size, load time (fresh instance + id array)
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import v8 from "node:v8"
import { performance } from "node:perf_hooks"
import { SCALES, RUNS, postsFor, gc, heapUsed, Results, lg } from "./lib.mjs"
import { apiNodeStream } from "./node-index-data.mjs"
import { tsSite, tsQuery, tsDistinct, schemaPaths, engine, API_TYPES } from "./columns-ts.mjs"
import { SlimRowWriter, WasmColumns } from "../src/columns.mjs"
import { compile } from "../src/abi.mjs"

const { LogFileDataStore } = await import(lg("node/datastore/logfile/index.js"))

const results = new Results("columns")
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-columns-bench-"))
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }))
const module = compile("lg-columns")
const SAMPLE = 20000
// (query workers size their slim-node budget from their heap: 1/10, 128–512 MB; this process
// stands in for a worker without a budget, like query-worker.ts:186-187)
const heapLimitMb = v8.getHeapStatistics().heap_size_limit / 1048576
engine.setSlimNodesHeap(heapLimitMb)
const slimBudgetMb = Math.min(512, Math.max(128, Math.round(heapLimitMb / 10)))

const ms = (t0) => performance.now() - t0
const stat = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return { median: s[Math.floor(s.length / 2)], min: s[0], max: s[s.length - 1], runs: xs }
}

for (const pages of SCALES) {
  const posts = postsFor(pages)
  const dir = path.join(root, `n${pages}`)
  fs.mkdirSync(dir)
  const slimFile = path.join(dir, "slim.bin")

  // ---- sourcing: the TS store and the slim rows from one node stream --------------------------
  const writer = new SlimRowWriter(slimFile)
  const postOrds = []
  const sample = []
  let ordinal = 0
  let slimMs = 0
  const t0 = performance.now()
  const { schema, ds } = await tsSite(apiNodeStream(posts), {
    dir: path.join(dir, "store"),
    types: API_TYPES,
    onNode(node) {
      const o = ordinal++
      const t = performance.now()
      writer.add(o, node)
      slimMs += performance.now() - t
      if (node.internal.type === "Post") {
        postOrds.push(o)
        if (sample.length < SAMPLE) sample.push(node)
      }
    },
  })
  writer.close()
  const ords = Uint32Array.from(postOrds)
  postOrds.length = 0
  console.log(
    `n=${pages}: ${posts} posts, ${ordinal} nodes sourced in ${(ms(t0) / 1000).toFixed(1)} s (slim rows ${(slimMs / 1000).toFixed(2)} s, ${(writer.bytes / 2 ** 20).toFixed(0)} MB), slim budget ${slimBudgetMb} MB`,
  )
  const paths = schemaPaths(schema, "Post")
  const byDate = { date: "DESC" }
  const sorts = engine.normalizeSort(byDate)
  const listPages = Math.ceil(posts / 20)

  // ---- 4: slim-row encode overhead on a sample ---------------------------------------------------
  {
    const runsSet = []
    const runsSlim = []
    for (let r = 0; r < Math.max(RUNS, 2); r++) {
      const sdir = path.join(dir, `sample${r}`)
      const store = new LogFileDataStore({ dir: sdir })
      await store.load?.()
      let t = performance.now()
      for (const node of sample) store.setNode(node)
      await store.flush?.()
      runsSet.push((ms(t) * 1e6) / sample.length)
      const w = new SlimRowWriter(path.join(dir, `sample${r}.slim`))
      t = performance.now()
      for (let i = 0; i < sample.length; i++) w.add(i, sample[i])
      w.close()
      runsSlim.push((ms(t) * 1e6) / sample.length)
      store.clear?.()
      fs.rmSync(sdir, { recursive: true, force: true })
    }
    // (the first run warms up both)
    const setNode = stat(runsSet.slice(1))
    const slim = stat(runsSlim.slice(1))
    // (the slim row is extra work on top of setNode: ts = setNode alone, wasm = setNode + slim row,
    // so the ratio is the sourcing slowdown (<1), not a speedup)
    const withSlim = stat(runsSet.slice(1).map((x, i) => x + runsSlim[i + 1]))
    results.add({
      n: pages,
      metric: "4 sourcing ns/node: setNode | setNode + slim row",
      ts: setNode,
      wasm: withSlim,
      unit: "ns/node",
      slimRowNs: slim,
    })
    results.add({
      n: pages,
      metric: "4 slim row bytes/node (whole run)",
      ts: null,
      wasm: writer.bytes / ordinal,
      unit: "B",
    })
  }
  sample.length = 0

  const tags = await tsDistinct(schema, "Post", undefined, undefined, { tags: "SELECT" })
  engine.clearQueryEngineCaches()

  const ts = { setup: [], heap: [], list: [], tag: [], distinct: [] }
  const wasm = {
    setup: [],
    heap: [],
    inUse: [],
    committed: [],
    list: [],
    tag: [],
    distinct: [],
    image: [],
    imageMake: [],
    imageBytes: 0,
    imageInUse: 0,
  }
  for (let r = 0; r < RUNS + 1; r++) {
    const keep = r > 0 // (run 0 warms up both sides)
    // ---- TS -------------------------------------------------------------------------------------
    engine.clearQueryEngineCaches()
    ds.trimCache?.()
    let h0 = heapUsed()
    let t = performance.now()
    let check = await tsQuery(schema, "Post", undefined, byDate, 0, 20)
    const tsFirst = check.ids
    check = await tsQuery(schema, "Post", { tags: { in: [tags[0]] } }, byDate, 0, 50)
    const tsSetup = ms(t)
    ds.trimCache?.()
    const tsHeap = heapUsed() - h0
    t = performance.now()
    let last
    for (let i = 1; i < listPages; i++)
      last = await tsQuery(schema, "Post", undefined, byDate, i * 20, 20)
    const tsList = (ms(t) * 1000) / Math.max(1, listPages - 1)
    const tsLast = last?.ids
    t = performance.now()
    const tsTags = []
    for (const tag of tags)
      tsTags.push(await tsQuery(schema, "Post", { tags: { in: [tag] } }, byDate, 0, 50))
    const tsTag = (ms(t) * 1000) / tags.length
    t = performance.now()
    const tsD = await tsDistinct(schema, "Post", undefined, undefined, { tags: "SELECT" })
    const tsDistinctMs = ms(t)
    engine.clearQueryEngineCaches()
    ds.trimCache?.()

    // ---- WASM -----------------------------------------------------------------------------------
    gc()
    h0 = heapUsed()
    t = performance.now()
    // (instantiation included: a worker pays it once, too)
    const cols = new WasmColumns({ module, slimFile })
    const in0 = cols.bytesInUse()
    cols.setType("Post", ords, ds.getNodeIdsByType("Post"))
    const hList = cols.planFor("Post", undefined, sorts, paths)
    const hTag0 = cols.planFor("Post", { tags: { in: [tags[0]] } }, sorts, paths)
    // (the columns both plans read: one pass)
    cols.prepare("Post", [["date"], ["tags"]])
    const w1 = cols.queryIds(hList, 0, 20)
    const w2 = cols.queryIds(hTag0, 0, 50)
    const wSetup = ms(t)
    const wHeap = heapUsed() - h0
    const inUse = cols.bytesInUse() - in0
    const committed = cols.bytesCommitted()
    if (cols.passes !== 1) throw new Error(`expected one pass, got ${cols.passes}`)
    t = performance.now()
    let wl
    for (let i = 1; i < listPages; i++)
      wl = cols.queryIds(cols.planFor("Post", undefined, sorts, paths), i * 20, 20)
    const wList = (ms(t) * 1000) / Math.max(1, listPages - 1)
    t = performance.now()
    const wTags = []
    for (const tag of tags)
      wTags.push(cols.queryIds(cols.planFor("Post", { tags: { in: [tag] } }, sorts, paths), 0, 50))
    const wTag = (ms(t) * 1000) / tags.length
    t = performance.now()
    const wD = cols.distinct(
      cols.planFor("Post", undefined, [], paths),
      ["tags"],
      0,
      undefined,
      paths,
    )
    const wDistinctMs = ms(t)
    // (same answers)
    const eq = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i])
    if (
      !eq(tsFirst, w1.ids) ||
      check.totalCount !== w2.totalCount ||
      !eq(check.ids, w2.ids) ||
      !eq(tsLast, wl?.ids) ||
      !eq(tsD, wD)
    )
      throw new Error("TS and WASM results differ")
    for (let i = 0; i < tags.length; i++)
      if (tsTags[i].totalCount !== wTags[i].totalCount || !eq(tsTags[i].ids, wTags[i].ids))
        throw new Error(`tag ${tags[i]} differs`)

    // ---- 5: image ---------------------------------------------------------------------------------
    t = performance.now()
    const image = cols.image("Post", r)
    const wImageMake = ms(t)
    gc()
    t = performance.now()
    const worker = new WasmColumns({ module, slimFile })
    worker.loadImage("Post", image, ds.getNodeIdsByType("Post"))
    const wi = worker.queryIds(worker.planFor("Post", undefined, sorts, paths), 0, 20)
    const wImage = ms(t)
    if (!eq(wi.ids, tsFirst) || worker.passes !== 0) throw new Error("image results differ")
    if (keep) {
      ;(ts.setup.push(tsSetup),
        ts.heap.push(tsHeap),
        ts.list.push(tsList),
        ts.tag.push(tsTag),
        ts.distinct.push(tsDistinctMs))
      ;(wasm.setup.push(wSetup),
        wasm.heap.push(wHeap),
        wasm.inUse.push(inUse),
        wasm.committed.push(committed))
      ;(wasm.list.push(wList),
        wasm.tag.push(wTag),
        wasm.distinct.push(wDistinctMs),
        wasm.image.push(wImage),
        wasm.imageMake.push(wImageMake))
      wasm.imageBytes = image.length
      wasm.imageInUse = worker.bytesInUse()
      wasm.imageCommitted = worker.bytesCommitted()
    }
  }
  const med = (xs) => stat(xs).median
  results.add({
    n: pages,
    metric: "1 setup (first list + first tag query, cold)",
    ts: stat(ts.setup),
    wasm: stat(wasm.setup),
    unit: "ms",
  })
  results.add({
    n: pages,
    // (WASM: linear memory committed – what the thread holds, it never shrinks; includes the
    // 2 MiB scratch and the pass's peak (hash table) – plus the JS heap delta of the shim)
    metric: "1 setup memory: TS heap delta | WASM JS heap delta + linear memory committed",
    ts: med(ts.heap) / 2 ** 20,
    wasm: (Math.max(0, med(wasm.heap)) + med(wasm.committed)) / 2 ** 20,
    unit: "MB",
    wasmJsHeapMB: med(wasm.heap) / 2 ** 20,
    wasmInUseMB: med(wasm.inUse) / 2 ** 20,
    wasmCommittedMB: med(wasm.committed) / 2 ** 20,
    slimBudgetMB: slimBudgetMb,
  })
  results.add({
    n: pages,
    metric: `2 list page query (${listPages - 1} pages after the first)`,
    ts: stat(ts.list),
    wasm: stat(wasm.list),
    unit: "µs/query",
  })
  results.add({
    n: pages,
    metric: `2 tag page query (${tags.length} tags, limit 50)`,
    ts: stat(ts.tag),
    wasm: stat(wasm.tag),
    unit: "µs/query",
  })
  results.add({
    n: pages,
    metric: "3 distinct(tags) over all posts",
    ts: stat(ts.distinct),
    wasm: stat(wasm.distinct),
    unit: "ms",
  })
  // (the image is made once by the main thread after its own setup (1), then copied to each worker)
  results.add({
    n: pages,
    metric: "5 worker start: TS setup (1) | image load + first query",
    ts: stat(ts.setup),
    wasm: stat(wasm.image),
    unit: "ms",
  })
  results.add({
    n: pages,
    metric: "5 image make (main thread, once)",
    ts: null,
    wasm: stat(wasm.imageMake),
    unit: "ms",
  })
  results.add({
    n: pages,
    metric: "5 image size | bytes_in_use after load",
    ts: null,
    wasm: wasm.imageBytes / 2 ** 20,
    unit: "MB",
    imageInUseMB: wasm.imageInUse / 2 ** 20,
    workerCommittedMB: wasm.imageCommitted / 2 ** 20,
  })
  ds.clear?.()
  fs.rmSync(dir, { recursive: true, force: true })
  gc()
}
