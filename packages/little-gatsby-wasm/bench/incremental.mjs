#!/usr/bin/env node
// Microbenchmark of lg-incremental (src/incremental.mjs) vs the real TS incremental state
// (packages/little-gatsby/dist build/incremental.js + build/state.js) on API-shaped data:
//   node --expose-gc bench/incremental.mjs [--n 100000,200000,400000] [--runs 3]
// Metrics (spike-plan.json lg-incremental microbench; see crates/lg-incremental/README.md):
//  1 load: readQueries + readHtml (JSON.parse; single and partitioned) vs load (readFileSync +
//    lg_alloc copy + inc_load; partitioned: head + chunks). Memory: JS heap retained vs WASM bytes
//  2 classify (warm, nothing changed): currentNodeStates + classifyPages incl. existsSync per page vs
//    begin + applyNodeChanges + setPages + classify incl. the recursive readdir listing ("listing")
//    and with the trusted manifest ("trust", sentinel matched)
//  3 unchanged-HTML loop (build/index.ts:684-702, htmlDigest + 2×existsSync) vs toRender
//  4 merging the worker QueryRecords of a cold build (query-workers.ts onMessage + done +
//    index.ts recordQuery/Object.assign; messages of 50 records through structuredClone) vs
//    RecordEncoder (worker) + transfer + addRecords
//  5 writing the state (writeHtml + writeQueries, single and partitioned, nothing changed) vs save
//  6 memory: heap / RSS per step (rows below with unit "MB")
//  + 2N existsSync alone, 2N fs.promises.stat with concurrency 64, and the readdir listing alone
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { SCALES, RUNS, gc, heapUsed, procMemory, time, Results } from "./lib.mjs"
import {
  inc,
  openBuildState,
  paths,
  componentQueries,
  makeSite,
  makePublic,
  writeTsState,
  wasmBuild0,
  queryRecord,
  allNodeChanges,
  SCHEMA_HASH,
  SSR_HASH,
} from "./incremental-data.mjs"
import { WasmBuildState, RecordEncoder, listOutputs } from "../src/incremental.mjs"

const results = new Results("incremental")
const MB = 1024 * 1024
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-incremental-bench-"))

async function mapLimit(items, limit, fn) {
  let next = 0
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) await fn(items[next++])
    }),
  )
}

for (const n of SCALES) {
  const dir = path.join(root, `n${n}`)
  const publicDir = path.join(dir, "public")
  const cacheTs = path.join(dir, "cache-ts")
  const cacheTsP = path.join(dir, "cache-ts-p")
  const cacheWasm = path.join(dir, "cache-wasm")
  const cacheWasmP = path.join(dir, "cache-wasm-p")
  console.log(`\n== ${n} pages: generating site, public/ and states …`)
  const site = await makeSite(n)
  const N = site.pages.length
  makePublic(site, publicDir)
  await writeTsState(site, cacheTs, "single")
  await writeTsState(site, cacheTsP, "partitioned")
  wasmBuild0(site, cacheWasm, publicDir, "single")
  wasmBuild0(site, cacheWasmP, publicDir, "partitioned")
  const fileSize = (f) => fs.statSync(f).size
  const dirSize = (d) =>
    fs
      .readdirSync(d, { recursive: true })
      .reduce(
        (s, f) => s + (fs.statSync(path.join(d, f)).isFile() ? fileSize(path.join(d, f)) : 0),
        0,
      )
  results.add({
    n: N,
    metric: "state on disk (single)",
    ts:
      (fileSize(path.join(cacheTs, "data/query-state.json")) +
        fileSize(path.join(cacheTs, "html-state.json"))) /
      MB,
    wasm: fileSize(path.join(cacheWasm, "lg-incremental/state.bin")) / MB,
    unit: "MB",
  })
  results.add({
    n: N,
    metric: "state on disk (partitioned)",
    ts: dirSize(cacheTsP) / MB,
    wasm: dirSize(path.join(cacheWasmP, "lg-incremental")) / MB,
    unit: "MB",
  })

  // ---- 1 load ---------------------------------------------------------------------------------
  const tsLoad = (cache, layout) => {
    const bs = openBuildState(cache, layout)
    return { html: bs.readHtml(), queries: bs.readQueries() }
  }
  const wasmLoad = (cache, layout) => {
    const ws = new WasmBuildState()
    if (!ws.load(cache, layout)) throw new Error("wasm load failed")
    return ws
  }
  // warm up both
  tsLoad(cacheTs, "single")
  wasmLoad(cacheWasm, "single")
  results.add({
    n: N,
    metric: "1 load (single)",
    ts: await time(() => tsLoad(cacheTs, "single")),
    wasm: await time(() => wasmLoad(cacheWasm, "single")),
  })
  results.add({
    n: N,
    metric: "1 load (partitioned)",
    ts: await time(() => tsLoad(cacheTsP, "partitioned")),
    wasm: await time(() => wasmLoad(cacheWasmP, "partitioned")),
  })
  {
    // memory retained by the loaded previous state
    let h0 = heapUsed()
    const r0 = procMemory().rss
    let keep = tsLoad(cacheTs, "single")
    const tsHeap = heapUsed() - h0
    const tsRss = procMemory().rss - r0
    keep = null
    void keep
    h0 = heapUsed()
    const r1 = procMemory().rss
    let ws = wasmLoad(cacheWasm, "single")
    const wsHeap = heapUsed() - h0
    const b = ws.bytes()
    results.add({
      n: N,
      metric: "1 memory: loaded state (TS heap vs WASM in use + JS heap)",
      ts: tsHeap / MB,
      wasm: (b.inUse + wsHeap) / MB,
      unit: "MB",
    })
    results.add({
      n: N,
      metric: "1 memory: WASM committed (linear memory)",
      ts: tsHeap / MB,
      wasm: b.committed / MB,
      unit: "MB",
    })
    results.add({
      n: N,
      metric: "1 memory: RSS delta of the load",
      ts: tsRss / MB,
      wasm: (procMemory().rss - r1) / MB,
      unit: "MB",
    })
    ws = null
  }

  // ---- 2 classify, warm, nothing changed -----------------------------------------------------------
  const store = { countNodes: () => site.nodes.length, iterateNodes: () => site.nodes }
  const tsClassify = (prev) => {
    const current = inc.currentNodeStates({
      base: prev.queries,
      restored: true,
      changes: new Map(),
      store,
    })
    const nextQueries = inc.createQueryState(SCHEMA_HASH, current.states, current.count)
    const cls = inc.classifyPages({
      pages: site.pages,
      componentQueries,
      previous: prev.queries,
      nodes: nextQueries.nodes,
      changed: current.changed,
      schemaHash: SCHEMA_HASH,
      publicDir,
    })
    // index.ts: the nextQueries copy of the clean pages
    for (const page of cls.clean) nextQueries.pages[page.path] = prev.queries.pages[page.path]
    return { cls, nextQueries }
  }
  const prevTs = tsLoad(cacheTs, "single")
  const wsWarm = wasmLoad(cacheWasm, "single")
  const wasmClassify = (manifest) => {
    wsWarm.begin(SCHEMA_HASH)
    wsWarm.applyNodeChanges(new Map())
    wsWarm.setPages(site.pages, componentQueries)
    return wsWarm.classify(publicDir, { manifest })
  }
  tsClassify(prevTs)
  wasmClassify("listing")
  const tsCls = await time(() => tsClassify(prevTs))
  const wsCls = await time(() => wasmClassify("listing"))
  const wsClsTrust = await time(() => wasmClassify("trust"))
  const wsClsDirs = await time(() => wasmClassify("dirs"))
  const wsClsStat = await time(() => wasmClassify("stat"))
  results.add({
    n: N,
    metric: "2 classify, nothing changed (WASM: dirs manifest = auto with sentinel)",
    ts: tsCls,
    wasm: wsClsDirs,
  })
  results.add({
    n: N,
    metric: "2 classify, nothing changed (WASM: stat manifest = auto without sentinel)",
    ts: tsCls,
    wasm: wsClsStat,
  })
  results.add({
    n: N,
    metric: "2 classify, nothing changed (WASM: recursive readdir listing)",
    ts: tsCls,
    wasm: wsCls,
  })
  results.add({
    n: N,
    metric: "2 classify, nothing changed (WASM: trusted manifest, no fs)",
    ts: tsCls,
    wasm: wsClsTrust,
  })
  for (const m of ["listing", "dirs", "stat", "trust"]) {
    const check = wasmClassify(m)
    if (check.dirty.length !== 0)
      throw new Error(`${m}: expected 0 dirty, got ${check.dirty.length}`)
  }
  // classify parts on the WASM side (for the estimate)
  results.add({
    n: N,
    metric: "2a setPages (contextJson + batch + hashing)",
    ts: null,
    wasm: await time(() => {
      wsWarm.begin(SCHEMA_HASH)
      wsWarm.setPages(site.pages, componentQueries)
    }),
  })
  results.add({
    n: N,
    metric: "2b readdir listing of public/ alone",
    ts: null,
    wasm: await time(() => listOutputs(publicDir)),
  })
  results.add({
    n: N,
    metric: "2c existsSync ×2N alone (html + page-data)",
    ts: await time(() => {
      for (const p of site.pages) {
        fs.existsSync(paths.generateHtmlPath(publicDir, p.path))
        fs.existsSync(paths.generatePageDataPath(publicDir, p.path))
      }
    }),
    wasm: null,
  })
  results.add({
    n: N,
    metric: "2d fs.promises.stat ×2N, concurrency 64",
    ts: await time(() =>
      mapLimit(site.pages, 64, async (p) => {
        await fs.promises.stat(paths.generateHtmlPath(publicDir, p.path)).catch(() => {})
        await fs.promises.stat(paths.generatePageDataPath(publicDir, p.path)).catch(() => {})
      }),
    ),
    wasm: null,
  })
  {
    // memory of the classify step (loaded + classified; WASM measured first, then TS)
    let h0 = heapUsed()
    let ws = wasmLoad(cacheWasm, "single")
    ws.begin(SCHEMA_HASH)
    ws.applyNodeChanges(new Map())
    ws.setPages(site.pages, componentQueries)
    let cls = ws.classify(publicDir, { manifest: "dirs" })
    const wsJs = Math.max(0, heapUsed() - h0)
    const b = ws.bytes()
    const hb = ws.heap()
    void cls
    ws = cls = null
    h0 = heapUsed()
    let keep = tsClassify(tsLoad(cacheTs, "single"))
    const tsAll = heapUsed() - h0
    keep = null
    void keep
    results.add({
      n: N,
      metric: "6 memory: loaded + classified (TS heap vs WASM in use + JS shim heap)",
      ts: tsAll / MB,
      wasm: (b.inUse + wsJs) / MB,
      unit: "MB",
    })
    results.add({
      n: N,
      metric: "6 memory: WASM committed after classify",
      ts: tsAll / MB,
      wasm: b.committed / MB,
      unit: "MB",
    })
    results.add({
      n: N,
      metric: "6 memory: WASM breakdown nodes/prev/cur/buffers (+2 MiB scratch)",
      ts: null,
      wasm: (hb.nodes + hb.previous + hb.current + hb.buffers) / MB,
      unit: "MB",
      breakdown: hb,
    })
  }

  // ---- 3 unchanged-HTML loop --------------------------------------------------------------------
  {
    const { nextQueries } = tsClassify(prevTs)
    const previous = prevTs.html
    /** build/index.ts:684-702, verbatim (inline there) */
    const tsLoop = () => {
      const nextState = { ssrHash: "", pages: {} }
      const outdated = []
      let skipped = 0
      for (const page of site.pages) {
        const digest = inc.htmlDigest(page, nextQueries.pages[page.path].r)
        nextState.pages[page.path] = digest
        if (
          previous?.ssrHash === SSR_HASH &&
          previous.pages[page.path] === digest &&
          fs.existsSync(paths.generateHtmlPath(publicDir, page.path)) &&
          fs.existsSync(paths.generatePageDataPath(publicDir, page.path))
        ) {
          skipped++
          continue
        }
        outdated.push(page)
      }
      return { outdated, skipped, nextState }
    }
    wasmClassify("dirs")
    tsLoop()
    wsWarm.toRender(SSR_HASH)
    const tsT = await time(tsLoop)
    const wsT = await time(() => wsWarm.toRender(SSR_HASH))
    if (wsWarm.toRender(SSR_HASH).render.length !== tsLoop().outdated.length)
      throw new Error("unchanged-html mismatch")
    // (the WASM side checks the outputs in classify, the TS loop here: compare 2 + 3 together)
    results.add({
      n: N,
      metric: "3 unchanged-HTML loop, nothing changed (WASM: output checks were done in classify)",
      ts: tsT,
      wasm: wsT,
    })
    const sum = (a, b) => ({ median: a.median + b.median, min: a.min + b.min, max: a.max + b.max })
    results.add({
      n: N,
      metric: "2+3 classify + unchanged-HTML loop (TS: 3N existsSync; WASM: dirs manifest)",
      ts: sum(tsCls, tsT),
      wasm: sum(wsClsDirs, wsT),
    })
    results.add({
      n: N,
      metric:
        "2+3 classify + unchanged-HTML loop (TS: 3N existsSync; WASM: stat manifest, 2N existsSync)",
      ts: sum(tsCls, tsT),
      wasm: sum(wsClsStat, wsT),
    })
  }

  // ---- 4 worker record merge (cold build: every page queried) -------------------------------------
  {
    const records = site.pages.map((_, i) => queryRecord(site, i))
    const digests = records.map(([p, r], i) => inc.htmlDigest(site.pages[i], r))
    // the worker messages (what query-worker.ts posts: queries + render digests, 50 per batch)
    const messages = []
    for (let i = 0; i < N; i += 50) {
      const queries = records.slice(i, i + 50)
      const d = {}
      for (let k = i; k < Math.min(N, i + 50); k++) d[records[k][0]] = digests[k]
      messages.push({
        type: "batch",
        queries,
        render: { rendered: queries.length, skipped: 0, digests: d, errors: [] },
      })
    }
    const queryHashes = new Map(
      site.pages.map((p) => [p.path, inc.pageQueryHash(p, componentQueries[p.componentPath])]),
    )
    const tsMerge = () => {
      // query-workers.ts onMessage (per message) + done(), then build/index.ts
      const queries = new Map()
      const render = { rendered: 0, skipped: 0, digests: {}, errors: [] }
      for (const m of messages) {
        const msg = structuredClone(m)
        for (const q of msg.queries) queries.set(q[0], q)
        render.rendered += msg.render.rendered
        Object.assign(render.digests, msg.render.digests)
      }
      const res = { queries: [...queries.values()], render }
      const nextQueries = { pages: {} }
      for (const [pagePath, r, nn, c] of res.queries)
        nextQueries.pages[pagePath] = { q: queryHashes.get(pagePath), r, n: nn, c }
      const nextState = { ssrHash: "", pages: {} }
      Object.assign(nextState.pages, res.render.digests)
      return { nextQueries, nextState }
    }
    const ws = new WasmBuildState()
    ws.begin(SCHEMA_HASH)
    ws.applyNodeChanges(allNodeChanges(site))
    ws.setPages(site.pages, componentQueries)
    const encodeAll = () => {
      const out = []
      const enc = new RecordEncoder()
      for (let i = 0; i < N; i++) {
        const [, r, nn, c] = records[i]
        enc.add(i, r, nn, c)
        if (enc.count === 50) out.push(enc.take())
      }
      if (enc.count) out.push(enc.take())
      return out
    }
    const wsMerge = () => {
      for (const b of encodeAll()) {
        const moved = structuredClone(b, { transfer: [b.buffer] })
        ws.addRecords(moved)
      }
      ws.toRender(SSR_HASH)
    }
    const reset = () => ws.classify(publicDir, { manifest: "trust" })
    tsMerge()
    reset()
    wsMerge()
    const tsT = await time(tsMerge)
    const wsT = await time(() => {
      reset()
      wsMerge()
    })
    const resetT = await time(reset)
    results.add({
      n: N,
      metric:
        "4 merge worker records, cold (TS: clone+merge; WASM: encode+transfer+addRecords+html digests)",
      ts: tsT,
      wasm: {
        median: wsT.median - resetT.median,
        min: wsT.min - resetT.median,
        max: wsT.max - resetT.median,
      },
    })
    results.add({
      n: N,
      metric: "4a worker-side RecordEncoder alone",
      ts: null,
      wasm: await time(encodeAll),
    })
    // memory of the merged state
    let h0 = heapUsed()
    let keep = tsMerge()
    const tsHeap = heapUsed() - h0
    keep = null
    void keep
    results.add({
      n: N,
      metric: "6 memory: merged records (TS nextQueries+nextState heap vs WASM in use)",
      ts: tsHeap / MB,
      wasm: ws.bytes().inUse / MB,
      unit: "MB",
    })
    results.add({
      n: N,
      metric: "6 memory: merged records (TS heap vs WASM committed linear memory)",
      ts: tsHeap / MB,
      wasm: ws.bytes().committed / MB,
      unit: "MB",
    })
  }

  // ---- 5 writing the state (nothing changed) ---------------------------------------------------------
  {
    const { nextQueries } = tsClassify(prevTs)
    const html = prevTs.html
    nextQueries.generation = "gen-0"
    const tsWriteSingle = async () => {
      const bs = openBuildState(cacheTs, "single")
      bs.writeHtml(html)
      await bs.writeQueries(nextQueries)
    }
    // partitioned: a fresh state per run (a new process has no `lastWritten` identities)
    const tsWritePart = async (state) => {
      const bs = openBuildState(cacheTsP, "partitioned")
      bs.writeHtml(state.html)
      await bs.writeQueries(state.queries)
    }
    const fresh = () => tsLoad(cacheTsP, "partitioned")
    wasmClassify("dirs")
    wsWarm.toRender(SSR_HASH)
    await tsWriteSingle()
    results.add({
      n: N,
      metric: "5 write state (single)",
      ts: await time(tsWriteSingle),
      wasm: await time(() =>
        wsWarm.save(cacheWasm, { generation: "gen-0", outputGeneration: "out-0" }),
      ),
    })
    const states = Array.from({ length: RUNS + 1 }, fresh)
    await tsWritePart(states.pop())
    const tsP = await time((i) => tsWritePart(states[i]))
    const wsP = await time(() =>
      wsWarm.save(cacheWasmP, {
        layout: "partitioned",
        generation: "gen-0",
        outputGeneration: "out-0",
      }),
    )
    results.add({
      n: N,
      metric: "5 write state (partitioned, nothing changed)",
      ts: tsP,
      wasm: wsP,
    })
  }
  results.add({
    n: N,
    metric: "6 process RSS at end of scale",
    ts: null,
    wasm: procMemory().rss / MB,
    unit: "MB",
  })
  fs.rmSync(dir, { recursive: true, force: true })
  gc()
}
fs.rmSync(root, { recursive: true, force: true })
