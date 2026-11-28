#!/usr/bin/env node
// Microbenchmark of lg-node-index vs the real LogFileDataStore index (packages/little-gatsby/dist)
// on API-shaped nodes (bench/node-index-data.mjs) at 100k/200k/400k pages:
//   node --expose-gc bench/node-index.mjs [--n 100000,200000,400000] [--runs 3]
// Metrics (see crates/lg-node-index/README.md):
//  1 ingest: setNode + flush of every node, with the reducer bookkeeping the index replaces
//    (TS: getNodeType, recordNodeChange, nodesTouched.add; WASM: all inside put_batch). Both sides
//    encode with the same msgpackr codec setup and write the same records; `baseline` is that
//    encode + write without any index (WasmLogStore with index: false), so index ns/node =
//    (total - baseline) / nodes
//  2 memory (each side in a fresh process, bench/node-index-mem.mjs; WASM reported both as bytes
//    in use and as committed linear memory): JS heapUsed delta after gc of a store fed a node
//    stream nothing else keeps (TS: the store's Maps + nodeChanges + nodesTouched; WASM: JS heap
//    delta + lg_bytes_in_use / lg_bytes_committed), and RSS
//  3 persist: LogFileDataStore.persist() (first: index snapshot) vs WasmLogStore.persist() (image)
//  4 load: a fresh store's load() in the main thread, and in 3 worker_threads at once (readonly)
//  5 locate: 100k random ids, TS addresses.get (+ offset unpacking) vs locate() per id and batched
//  6 stale pass: deleteStaleNodes' typed walk (verbatim copy) vs ni_stale, 1% untouched
//  7 getNodeIdsByType("Post") string[]: TS Set copy vs WASM first (decode) and cached call
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { performance } from "node:perf_hooks"
import { SCALES, RUNS, postsFor, gc, time, Results, lg } from "./lib.mjs"
import { apiNodes, apiNodeStream, rng } from "./node-index-data.mjs"
import { WasmLogStore } from "../src/node-index-store.mjs"
import { compile } from "../src/abi.mjs"

const { LogFileDataStore } = await import(lg("node/datastore/logfile/index.js"))
const { recordNodeChange, resetNodeChanges } = await import(lg("node/redux/node-changes.js"))

const results = new Results("node-index")
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-node-index-bench-"))
const module = compile("lg-node-index")
let dirSeq = 0
const freshDir = () => path.join(root, `s${dirSeq++}`)
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true })

/** the TS side of CREATE_NODE that the index replaces (redux/reducers.ts:56-66) */
function tsIngest(nodes, dir) {
  resetNodeChanges()
  const ds = new LogFileDataStore({ dir })
  const touched = new Set()
  for (const node of nodes) {
    const previousType = ds.getNodeType(node.id)
    ds.setNode(node)
    recordNodeChange(node, previousType)
    touched.add(node.id)
  }
  return { ds, touched }
}
function wasmIngest(nodes, dir, index = true) {
  const ws = new WasmLogStore({ dir, module, index })
  for (const node of nodes) ws.setNode(node)
  return ws
}

/** bootstrap.ts:205-238 deleteStaleNodes (typed path), verbatim apart from ds/getNode passed in */
function tsStale(ds, nodesTouched, statefulSourcePlugins, getNode) {
  const stale = []
  const isStateful = (node) => !!node && statefulSourcePlugins.has(node.internal.owner ?? "")
  const ownerIsStateful = (id) => {
    const owner = statefulSourcePlugins.size ? ds.getNodeOwner?.(id) : undefined
    return owner !== undefined && statefulSourcePlugins.has(owner)
  }
  const rootIdOf = (id) => {
    const seen = new Set()
    let current = id
    for (;;) {
      seen.add(current)
      const parent = ds.getNodeParent(current)
      if (!parent || seen.has(parent) || ds.getNodeType?.(parent) === undefined) return current
      current = parent
    }
  }
  for (const type of ds.getTypes()) {
    if (type === "SitePage") continue
    for (const id of ds.getNodeIdsByType(type)) {
      const rootId = rootIdOf(id)
      if (nodesTouched.has(rootId)) continue
      if (ownerIsStateful(id) || (rootId !== id && ownerIsStateful(rootId))) continue
      const node = getNode(id)
      if (!node || isStateful(node) || isStateful(getNode(rootId))) continue
      stale.push(node)
    }
  }
  return stale
}

async function inWorkers(kind, dir, count = 3) {
  const workers = await Promise.all(
    Array.from({ length: count }, () => {
      const w = new Worker(new URL("./node-index-worker.mjs", import.meta.url), {
        // (global.gc is there: --expose-gc is a V8 flag of the process)
        workerData: { kind, dir, module: kind === "wasm" ? module : undefined },
      })
      return new Promise((resolve) => w.once("message", () => resolve(w)))
    }),
  )
  const t = performance.now()
  const reports = await Promise.all(
    workers.map(
      (w) =>
        new Promise((resolve) => {
          w.once("message", resolve)
          w.postMessage("load")
        }),
    ),
  )
  const wall = performance.now() - t
  await Promise.all(
    workers.map(
      (w) =>
        new Promise((resolve) => {
          w.once("exit", resolve)
          w.postMessage("exit")
        }),
    ),
  )
  return { wall, reports }
}

const mb = (b) => b / 2 ** 20

/** runs bench/node-index-mem.mjs in a fresh process (heap deltas free of this process' garbage) */
function memProbe(kind, mode, posts, dir) {
  const r = spawnSync(
    process.execPath,
    [
      "--expose-gc",
      fileURLToPath(new URL("./node-index-mem.mjs", import.meta.url)),
      kind,
      mode,
      String(posts),
      dir,
    ],
    { encoding: "utf8", maxBuffer: 1 << 24 },
  )
  if (r.status !== 0) throw new Error(`memory probe ${kind} ${mode} failed: ${r.stderr}`)
  return JSON.parse(r.stdout.trim().split("\n").at(-1))
}

for (const pages of SCALES) {
  const posts = postsFor(pages)
  const nodes = await apiNodes(posts)
  const N = nodes.length
  console.log(`\n== ${pages} pages: ${posts} posts, ${N} nodes`)

  // ---- 1 ingest ------------------------------------------------------------------------------
  // (warm-up of both paths and the codec)
  {
    const warm = nodes.slice(0, 20000)
    const a = tsIngest(warm, freshDir())
    await a.ds.ready()
    a.ds.close()
    const w = wasmIngest(warm, freshDir())
    w.flush()
    w.close()
    wasmIngest(warm, freshDir(), false).close()
  }
  const keep = { ts: undefined, wasm: undefined }
  // (order: the stores kept for the later metrics are created last, so their live heap does not
  // slow down the GC of the other runs: baseline, WASM, TS datastore-only, then TS)
  // (the encode + write baseline: one full-size warm-up, then measured before and after the WASM
  // runs; the lower median is subtracted. A single cold baseline run came out slower than the
  // WASM total at 400k, i.e. negative index work)
  const baseRun = async () => {
    const dir = freshDir()
    const ws = wasmIngest(nodes, dir, false)
    ws.flush()
    ws.close()
    rm(dir)
  }
  await baseRun()
  const base1 = await time(baseRun)
  const wIngest = await time(async (i) => {
    const dir = freshDir()
    const ws = wasmIngest(nodes, dir)
    ws.flush()
    if (i === RUNS - 1) keep.wasm = { ws, dir }
    else {
      ws.close()
      rm(dir)
    }
  })
  const base2 = await time(baseRun)
  const base = base1.median <= base2.median ? base1 : base2
  // (the datastore part alone: no reducer bookkeeping on the TS side)
  const tsDsOnly = await time(async () => {
    const dir = freshDir()
    const ds = new LogFileDataStore({ dir })
    for (const node of nodes) ds.setNode(node)
    await ds.ready()
    ds.close()
    rm(dir)
  })
  resetNodeChanges()
  const tIngest = await time(async (i) => {
    const dir = freshDir()
    const r = tsIngest(nodes, dir)
    await r.ds.ready()
    if (i === RUNS - 1) keep.ts = { ...r, dir }
    else {
      r.ds.close()
      rm(dir)
    }
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "ingest total (setNode+flush+bookkeeping)",
    ts: tIngest,
    wasm: wIngest,
    baseline: base,
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "ingest, TS datastore only (no bookkeeping) vs WASM total",
    ts: tsDsOnly,
    wasm: wIngest,
    baseline: base,
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "ingest index work ns/node, TS datastore only (total - baseline)",
    ts: ((tsDsOnly.median - base.median) * 1e6) / N,
    wasm: ((wIngest.median - base.median) * 1e6) / N,
    unit: "ns/node",
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "ingest index work ns/node (total - encode+write baseline)",
    ts: ((tIngest.median - base.median) * 1e6) / N,
    wasm: ((wIngest.median - base.median) * 1e6) / N,
    unit: "ns/node",
  })

  // ---- 3 persist -----------------------------------------------------------------------------
  const { ds, touched } = keep.ts
  const { ws } = keep.wasm
  const tPersist = await time(() => ds.persist(), 1)
  const wPersist = await time(() => ws.persist(), 1)
  const tsIndexBytes = fs.statSync(path.join(keep.ts.dir, "index")).size
  const wImageBytes = fs.statSync(path.join(keep.wasm.dir, "index.lgim")).size
  results.add({
    n: pages,
    nodes: N,
    metric: "persist (index snapshot / image)",
    ts: tPersist,
    wasm: wPersist,
    tsBytes: tsIndexBytes,
    wasmBytes: wImageBytes,
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "index file size",
    ts: mb(tsIndexBytes),
    wasm: mb(wImageBytes),
    unit: "MB",
  })

  // ---- 5 random locate -----------------------------------------------------------------------
  const allIds = [...ds.inspect().ids()]
  const random = rng(5)
  const sample = Array.from({ length: 100_000 }, () => allIds[Math.floor(random() * allIds.length)])
  const addresses = ds.addresses // (private field of the TS class: the index Map itself)
  let sink = 0
  const locTs = () => {
    // offsetOf (datastore/logfile/index.ts:369) + the address Map lookup of getNode (index.ts:971)
    for (const id of sample) {
      const a = addresses.get(id)
      sink += Math.floor(a / 65536)
    }
  }
  const locW = () => {
    const idx = ws.idx
    for (const id of sample) if (idx.locate(id) === 1) sink += idx.loc.off
  }
  const offs = new Float64Array(sample.length)
  const lens = new Uint32Array(sample.length)
  const locWB = () => {
    ws.idx.locateBatch(sample, offs, lens)
    sink += offs[0]
  }
  ;(locTs(), locW(), locWB())
  const tLoc = await time(locTs)
  const wLoc = await time(locW)
  const wLocB = await time(locWB)
  results.add({
    n: pages,
    nodes: N,
    metric: "locate 100k random ids, ns/lookup (per id)",
    ts: (tLoc.median * 1e6) / 1e5,
    wasm: (wLoc.median * 1e6) / 1e5,
    unit: "ns",
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "locate 100k random ids, ns/lookup (batched)",
    ts: (tLoc.median * 1e6) / 1e5,
    wasm: (wLocB.median * 1e6) / 1e5,
    unit: "ns",
  })

  // ---- 6 stale pass --------------------------------------------------------------------------
  const nextRun = new Set(allIds.filter(() => random() >= 0.01))
  ws.idx.clearTouched()
  ws.idx.touch([...nextRun])
  const none = new Set()
  // (both sides decode every stale node in every run: the TS store's NodeCache would otherwise
  // answer the getNode calls of runs 2+, while WasmLogStore has no cache; one warm-up each)
  const tsStaleRun = () => {
    ds.trimCache()
    sink += tsStale(ds, nextRun, none, (id) => ds.getNode(id)).length
  }
  const wStaleRun = () => {
    for (const id of ws.idx.staleIds(none)) sink += ws.getNode(id) ? 1 : 0
  }
  ;(tsStaleRun(), wStaleRun())
  const tStale = await time(tsStaleRun)
  const wStale = await time(wStaleRun)
  results.add({
    n: pages,
    nodes: N,
    metric: "stale-node pass (1% untouched, getNode of the stale)",
    ts: tStale,
    wasm: wStale,
  })

  // ---- 7 getNodeIdsByType --------------------------------------------------------------------
  const tIds = await time(() => {
    sink += ds.getNodeIdsByType("Post").length
  })
  const wIdsFirst = await time(() => {
    ws.idx.idCache.clear()
    sink += ws.idx.getNodeIdsByType("Post").length
  })
  const wIdsCached = await time(() => {
    sink += ws.idx.getNodeIdsByType("Post").length
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "getNodeIdsByType(Post) string[] (wasm: materialize)",
    ts: tIds,
    wasm: wIdsFirst,
  })
  results.add({
    n: pages,
    nodes: N,
    metric: "getNodeIdsByType(Post) string[] (wasm: cached per tick)",
    ts: tIds,
    wasm: wIdsCached,
  })

  ds.close()
  ws.close()
  const tsDir = keep.ts.dir
  const wDir = keep.wasm.dir
  keep.ts = keep.wasm = undefined
  touched.clear()
  resetNodeChanges()

  // ---- 4 load: main thread and 3 workers ------------------------------------------------------
  {
    let loaded
    const tLoad = await time(async () => {
      loaded?.close()
      loaded = new LogFileDataStore({ dir: tsDir, readonly: true })
      await loaded.load()
    })
    loaded.close()
    let wl
    const wLoad = await time(() => {
      wl?.close()
      wl = new WasmLogStore({ dir: wDir, module, readonly: true })
      wl.load({ verify: true })
    })
    wl.close()
    results.add({
      n: pages,
      nodes: N,
      metric: "load index, main thread (wasm: incl. checksum)",
      ts: tLoad,
      wasm: wLoad,
    })
    // memory of a loaded index (main thread, writer: with digests and owners), each side in a
    // fresh process (see bench/node-index-mem.mjs)
    const tm = memProbe("ts", "load", posts, tsDir)
    const wm = memProbe("wasm", "load", posts, wDir)
    results.add({
      n: pages,
      nodes: N,
      metric: "memory of a loaded index (main), MB",
      ts: mb(tm.heapDelta),
      wasm: mb(wm.heapDelta + wm.wasmInUse),
      unit: "MB",
      wasmJsHeap: mb(wm.heapDelta),
      wasmInUse: mb(wm.wasmInUse),
      wasmCommitted: mb(wm.wasmCommitted),
      rssDelta: { ts: mb(tm.rssDelta), wasm: mb(wm.rssDelta) },
    })
    // (linear memory never shrinks: what the instance holds is its committed size, scratch, stack
    // and allocator slack included)
    results.add({
      n: pages,
      nodes: N,
      metric: "memory of a loaded index (main), WASM committed, MB",
      ts: mb(tm.heapDelta),
      wasm: mb(wm.heapDelta + wm.wasmCommitted),
      unit: "MB",
    })
    const tw = await inWorkers("ts", tsDir)
    const ww = await inWorkers("wasm", wDir)
    const avg = (r, k) => r.reports.reduce((s, x) => s + x[k], 0) / r.reports.length
    results.add({
      n: pages,
      nodes: N,
      metric: "load index in 3 workers at once (wall)",
      ts: tw.wall,
      wasm: ww.wall,
      tsPerWorker: avg(tw, "ms"),
      wasmPerWorker: avg(ww, "ms"),
    })
    results.add({
      n: pages,
      nodes: N,
      metric: "memory of a loaded index per worker, MB",
      ts: mb(avg(tw, "heapDelta")),
      wasm: mb(avg(ww, "heapDelta") + avg(ww, "wasmInUse")),
      unit: "MB",
      wasmCommitted: mb(avg(ww, "wasmCommitted")),
    })
    results.add({
      n: pages,
      nodes: N,
      metric: "memory of a loaded index per worker, WASM committed, MB",
      ts: mb(avg(tw, "heapDelta")),
      wasm: mb(avg(ww, "heapDelta") + avg(ww, "wasmCommitted")),
      unit: "MB",
    })
  }
  rm(tsDir)
  rm(wDir)

  // ---- 2 memory of the ingested index (each side in a fresh process: bench/node-index-mem.mjs)
  {
    const dir = freshDir()
    const tm = memProbe("ts", "ingest", posts, dir)
    rm(dir)
    const dir2 = freshDir()
    const wm = memProbe("wasm", "ingest", posts, dir2)
    rm(dir2)
    const wasmLive = wm.heapDelta + wm.wasmInUse
    results.add({
      n: pages,
      nodes: N,
      metric: "memory after ingest (TS heap delta vs WASM heap delta + bytes_in_use), MB",
      ts: mb(tm.heapDelta),
      wasm: mb(wasmLive),
      unit: "MB",
      wasmJsHeap: mb(wm.heapDelta),
      wasmInUse: mb(wm.wasmInUse),
      wasmCommitted: mb(wm.wasmCommitted),
      bytesPerNode: { ts: tm.heapDelta / N, wasm: wasmLive / N },
    })
    results.add({
      n: pages,
      nodes: N,
      metric: "memory after ingest, WASM committed (heap delta + linear memory), MB",
      ts: mb(tm.heapDelta),
      wasm: mb(wm.heapDelta + wm.wasmCommitted),
      unit: "MB",
    })
    results.add({
      n: pages,
      nodes: N,
      metric: "RSS growth during the memory ingest, MB (noisy)",
      ts: mb(tm.rssDelta),
      wasm: mb(wm.rssDelta),
      unit: "MB",
    })
  }
  nodes.length = 0
  gc()
  if (sink === 0.5) console.log(sink)
}
rm(root)
