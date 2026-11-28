// lg-runtime microbenchmark: the cost of the boundary itself, and the shared-memory gate numbers.
//   node --expose-gc bench/runtime.mjs [--n 100000,200000,400000] [--runs 3] [--region-mb 200]
// ids are real node ids: createNodeId(`Post-${i}`) of packages/little-gatsby/dist (UUID v5).
// "ts" = the JS structure the TS implementation uses for the same job (a Map<string, …> keyed by
// node id, string[] id lists), "wasm" = the crossing through src/runtime.mjs INCLUDING the shim
// (encodeInto, view refresh, ordinal->string mapping where the TS side returns strings).
// Scale-independent rows have n = 0. Writes bench/results/runtime.json.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { Worker } from "node:worker_threads"
import { performance } from "node:perf_hooks"
import { pack, unpack } from "msgpackr"
import { loadCore, probeInsert, makeLookup, lookupBatch, sliceOrdinals } from "../src/runtime.mjs"
import { args, gc, heapUsed, lg, opt, procMemory, Results, RUNS, SCALES, time } from "./lib.mjs"

const here = import.meta.dirname
const workerFile = new URL("./runtime-worker.mjs", import.meta.url)
const REGION_MB = Number(opt("--region-mb", 200))

// ---- child mode: PSS of 4 threads (see the end of the file) ---------------------------------------
if (args.includes("--pss-child")) {
  const mode = opt("--pss-child")
  const pages = Math.round((Number(opt("--region-mb", 200)) * 2 ** 20) / 65536)
  const base = procMemory()
  const workers = []
  if (mode !== "none") {
    const core = loadCore({ shared: mode === "shared" })
    const ptr = core.x.grow_test(pages)
    core.x.region_sum(ptr, pages * 65536)
    for (let i = 1; i <= 3; i++) {
      const w = new Worker(workerFile, {
        workerData: { task: "pss", core: core.workerData(i), pages, ptr },
      })
      await new Promise((resolve, reject) => {
        w.on("message", (m) => (m.ready ? resolve() : m.error && reject(new Error(m.error))))
        w.on("error", reject)
      })
      workers.push(w)
    }
  } else {
    // (the same 3 workers without any region: the baseline cost of the threads)
    for (let i = 1; i <= 3; i++) {
      const core = loadCore()
      const w = new Worker(workerFile, {
        workerData: { task: "pss", core: core.workerData(i), pages: 0 },
      })
      await new Promise((resolve) => w.on("message", (m) => m.ready && resolve()))
      workers.push(w)
    }
  }
  await new Promise((r) => setTimeout(r, 200))
  const mem = procMemory()
  process.stdout.write(JSON.stringify({ mode, base, mem }))
  for (const w of workers) w.postMessage("exit")
  await Promise.all(workers.map((w) => new Promise((r) => w.on("exit", r))))
  process.exit(0)
}

const results = new Results("runtime")
const { createNodeId } = await import(lg("node/utils/create-node-id.js"))
const nsPer = (ms, ops) => (ms * 1e6) / ops
const median = (t) => t.median

/** times `fn` (warmed up once), returns the median ns per op */
async function nsOp(fn, ops) {
  fn()
  const t = await time(fn)
  return nsPer(median(t), ops)
}

// ---- scale-independent: crossings, views, instantiation, SAB acceptance ------------------------
const priv = loadCore()
const shar = loadCore({ shared: true })
{
  const ITER = 2_000_000
  const jsNoop = (() => {
    function nop() {
      return 0
    }
    return nop
  })()
  let sink = 0
  const tsNs = await nsOp(() => {
    for (let i = 0; i < ITER; i++) sink += jsNoop()
  }, ITER)
  for (const [name, core] of [
    ["private", priv],
    ["shared", shar],
  ]) {
    const nop = core.x.lg_nop
    const wasmNs = await nsOp(() => {
      for (let i = 0; i < ITER; i++) sink += nop()
    }, ITER)
    results.add({
      n: 0,
      metric: `empty call (${name}; ts = JS function call)`,
      ts: tsNs,
      wasm: wasmNs,
      unit: "ns",
    })
  }
  // view refresh: the check when nothing grew, and the rebuild of the 4 views after a grow
  for (const [name, core] of [
    ["private", priv],
    ["shared", shar],
  ]) {
    const checkNs = await nsOp(() => {
      for (let i = 0; i < ITER; i++) core.refresh()
    }, ITER)
    const R = 100_000
    const rebuildNs = await nsOp(() => {
      for (let i = 0; i < R; i++) {
        core.buf = undefined
        core.refresh()
      }
    }, R)
    // a real grow: grow_test(1) allocates 64 KiB more than the heap has free, every call
    core.x.grow_free()
    const G = 200
    let grew = 0
    const growNs = await nsOp(() => {
      for (let i = 0; i < G; i++) {
        const before = core.memory.buffer.byteLength
        core.x.grow_test(16)
        core.refresh()
        if (core.buf.byteLength !== before) grew++
      }
      core.x.grow_free()
    }, G)
    results.add({
      n: 0,
      metric: `view refresh check, unchanged (${name})`,
      ts: null,
      wasm: checkNs,
      unit: "ns",
    })
    results.add({
      n: 0,
      metric: `view refresh after grow: rebuild 4 views (${name})`,
      ts: null,
      wasm: rebuildNs,
      unit: "ns",
    })
    results.add({
      n: 0,
      metric: `grow_test(16 pages = 1 MiB, filled) + refresh (${name}; grew ${grew}/${G * (RUNS + 1)})`,
      ts: null,
      wasm: growNs,
      unit: "ns",
    })
  }
  globalThis.__sink = sink
}

// instantiate per worker: the compiled Module via workerData vs compiling the bytes again
{
  for (const [name, core, file] of [
    ["private", priv, "lg-runtime.wasm"],
    ["shared", shar, "lg-runtime-shared.wasm"],
  ]) {
    const rows = []
    for (let i = 0; i < 3 * RUNS; i++) {
      const data = core.workerData(i + 1)
      const w = new Worker(workerFile, {
        workerData: { task: "instantiate", core: data, wasmFile: path.join(here, "../dist", file) },
      })
      const r = await new Promise((resolve, reject) => {
        w.on("message", (m) => m.done && (m.error ? reject(new Error(m.error)) : resolve(m.result)))
        w.on("error", reject)
      })
      await new Promise((res) => w.on("exit", res))
      core.releaseWorker(data)
      rows.push(r)
    }
    const med = (k) => rows.map((r) => r[k]).sort((a, b) => a - b)[rows.length >> 1]
    results.add({
      n: 0,
      metric: `worker attach: instantiate the workerData Module (${name})`,
      ts: null,
      wasm: med("instantiateMs"),
      unit: "ms",
    })
    results.add({
      n: 0,
      metric: `worker attach: + stack/TLS setup, init, 2 MiB scratch (${name})`,
      ts: null,
      wasm: med("attachMs"),
      unit: "ms",
    })
    results.add({
      n: 0,
      metric: `worker: compile the bytes again (${name}; V8 reuses its in-process native module cache)`,
      ts: null,
      wasm: med("compileMs"),
      unit: "ms",
    })
  }
}

// SharedArrayBuffer-backed views: accepted? cost vs a non-shared buffer (ts = non-shared)
{
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const plain = new Uint8Array(1 << 20)
  const shared = new Uint8Array(new SharedArrayBuffer(1 << 20))
  const id = createNodeId("Post-1")
  const accept = (fn) => {
    try {
      fn()
      return true
    } catch {
      return false
    }
  }
  const I = 1_000_000
  // encodeInto(36 B)
  const ok1 = accept(() => enc.encodeInto(id, shared))
  const e1 = await nsOp(() => {
    for (let i = 0; i < I; i++) enc.encodeInto(id, plain)
  }, I)
  const e2 = ok1
    ? await nsOp(() => {
        for (let i = 0; i < I; i++) enc.encodeInto(id, shared)
      }, I)
    : null
  results.add({
    n: 0,
    metric: `TextEncoder.encodeInto 36 B into a SAB view (accepted: ${ok1})`,
    ts: e1,
    wasm: e2,
    unit: "ns",
  })
  // TextDecoder.decode(36 B) – shared view directly, or slice() + decode
  enc.encodeInto(id, plain)
  enc.encodeInto(id, shared)
  const ok2 = accept(() => dec.decode(shared.subarray(0, 36)))
  const d1 = await nsOp(() => {
    for (let i = 0; i < I; i++) dec.decode(plain.subarray(0, 36))
  }, I)
  const d2 = ok2
    ? await nsOp(() => {
        for (let i = 0; i < I; i++) dec.decode(shared.subarray(0, 36))
      }, I)
    : await nsOp(() => {
        for (let i = 0; i < I; i++) dec.decode(shared.slice(0, 36))
      }, I)
  results.add({
    n: 0,
    metric: `TextDecoder.decode 36 B from a SAB view (accepted: ${ok2}${ok2 ? "" : ", copy"})`,
    ts: d1,
    wasm: d2,
    unit: "ns",
  })
  // fs.readSync of 1 MiB into a shared view
  const file = path.join(os.tmpdir(), `lg-runtime-bench-${process.pid}.bin`)
  fs.writeFileSync(file, Buffer.alloc(1 << 20, 7))
  const fd = fs.openSync(file, "r")
  const ok3 = accept(() => fs.readSync(fd, shared, 0, 1 << 20, 0))
  const R = 2000
  const r1 = await nsOp(() => {
    for (let i = 0; i < R; i++) fs.readSync(fd, plain, 0, 1 << 20, 0)
  }, R)
  const r2 = ok3
    ? await nsOp(() => {
        for (let i = 0; i < R; i++) fs.readSync(fd, shared, 0, 1 << 20, 0)
      }, R)
    : null
  fs.closeSync(fd)
  fs.rmSync(file)
  results.add({
    n: 0,
    metric: `fs.readSync 1 MiB into a SAB view (accepted: ${ok3}, read ok: ${ok3 && shared[12345] === 7})`,
    ts: r1 / 1000,
    wasm: r2 == null ? null : r2 / 1000,
    unit: "µs",
  })
  // msgpackr unpack of a node-sized record (~1.5 KB) from a shared view vs a Buffer
  const rec = {
    id,
    parent: null,
    children: [],
    internal: { type: "Post", contentDigest: "a".repeat(32), owner: "default-site-plugin" },
    title: "x".repeat(60),
    slug: "y".repeat(40),
    tags: ["a", "b", "c"],
    body: "<p>".padEnd(1200, "z"),
  }
  const packed = pack(rec)
  const plainBuf = Buffer.from(packed)
  const sharedBuf = new Uint8Array(new SharedArrayBuffer(packed.length))
  sharedBuf.set(packed)
  let ok4 = false
  try {
    ok4 = unpack(sharedBuf).id === id
  } catch {}
  const U = 200_000
  const u1 = await nsOp(() => {
    for (let i = 0; i < U; i++) unpack(plainBuf)
  }, U)
  const u2 = ok4
    ? await nsOp(() => {
        for (let i = 0; i < U; i++) unpack(sharedBuf)
      }, U)
    : await nsOp(() => {
        for (let i = 0; i < U; i++) unpack(Buffer.from(sharedBuf))
      }, U)
  results.add({
    n: 0,
    metric: `msgpackr unpack ${packed.length} B from a SAB view (accepted: ${ok4}${ok4 ? "" : ", copy"})`,
    ts: u1,
    wasm: u2,
    unit: "ns",
  })
}

// ---- per scale: the probe table vs a Map ------------------------------------------------------------
for (const n of SCALES) {
  // (review fix: FRESH cores per scale – the shared ones above grew to ~200 MB in the grow tests,
  // so a committed delta measured on them was always 0 and hid the index's real footprint)
  const scaleCores = [
    ["private", loadCore()],
    ["shared", loadCore({ shared: true })],
  ]
  gc()
  const hIds = heapUsed()
  const ids = Array.from({ length: n }, (_, i) => createNodeId(`Post-${i}`))
  const idStringBytes = heapUsed() - hIds
  // random access order (ids of a page's query result are not in insertion order)
  const order = Uint32Array.from({ length: n }, (_, i) => i)
  for (let i = n - 1, x = 12345; i > 0; i--) {
    x = (x * 1103515245 + 12345) >>> 0
    const j = x % (i + 1)
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  const queries = Array.from(order, (i) => ids[i])

  // build + bytes
  gc()
  let h0 = heapUsed()
  let map = new Map()
  for (let i = 0; i < n; i++) map.set(ids[i], i)
  const mapBytes = heapUsed() - h0
  const buildTs = await time(() => {
    const m = new Map()
    for (let i = 0; i < n; i++) m.set(ids[i], i)
  })
  for (const [name, core] of scaleCores) {
    core.x.probe_reset(0)
    const b0 = core.bytesInUse()
    const c0 = core.bytesCommitted()
    gc()
    h0 = heapUsed()
    probeInsert(core, ids)
    const shimBytes = heapUsed() - h0 // (the shim keeps nothing per id; measured anyway)
    const wasmBytes = core.bytesInUse() - b0
    const committedDelta = core.bytesCommitted() - c0 // (before the timed rebuilds below)
    const buildWasm = await time(() => probeInsert(core, ids))
    results.add({
      n,
      metric: `id index build (${name}; Map.set vs encode+probe_hash_insert)`,
      ts: buildTs,
      wasm: buildWasm,
    })
    results.add({
      n,
      metric: `id index bytes (${name}; ts = Map heap delta, ids already alive; wasm = lg_bytes_in_use delta incl. id bytes + JS shim)`,
      ts: mapBytes / 2 ** 20,
      wasm: (wasmBytes + Math.max(0, shimBytes)) / 2 ** 20,
      unit: "MB",
      committedDeltaMb: committedDelta / 2 ** 20,
      committedAfterRebuildsMb: core.bytesCommitted() / 2 ** 20, // (whole memory of this fresh core)
    })
    results.add({
      n,
      // (HYPOTHETICAL row: only valid if JS could drop its id strings. Any caller that looks ids up
      // BY STRING still holds them – then compare the row above: the probe table is bigger, it
      // copies the id bytes.)
      metric: `id index incl. the id strings (${name}; HYPOTHETICAL: ts = Map + string[] heap, wasm = probe table, only if JS keeps ordinals only)`,
      ts: (mapBytes + idStringBytes) / 2 ** 20,
      wasm: (wasmBytes + Math.max(0, shimBytes)) / 2 ** 20,
      unit: "MB",
    })
  }

  // single lookups: Map.get vs encodeInto + probe_lookup
  let sink = 0
  const tsLookup = await nsOp(() => {
    for (let i = 0; i < n; i++) sink += map.get(queries[i])
  }, n)
  for (const [name, core] of scaleCores) {
    const lookup = makeLookup(core) // (checks memory.buffer every call, refreshes when it grew)
    const fast = makeLookup(core, { refreshEachCall: false })
    let bad = 0
    for (let i = 0; i < n; i += 101) if (lookup(queries[i]) !== order[i]) bad++
    if (bad) throw new Error(`${name}: ${bad} wrong lookups`)
    const w1 = await nsOp(() => {
      for (let i = 0; i < n; i++) sink += lookup(queries[i])
    }, n)
    const w2 = await nsOp(() => {
      for (let i = 0; i < n; i++) sink += fast(queries[i])
    }, n)
    results.add({
      n,
      metric: `lookup 1 id (${name}; Map.get vs encodeInto+probe_lookup, refresh check per call)`,
      ts: tsLookup,
      wasm: w1,
      unit: "ns",
      gate: "≤ 250 ns",
      pass: w1 <= 250,
    })
    results.add({
      n,
      metric: `lookup 1 id (${name}; view cached per batch)`,
      ts: tsLookup,
      wasm: w2,
      unit: "ns",
    })
  }

  // 500-id batches: Map.get ×500 into a Float64Array vs encodeStrings + lookup_batch + read view
  const B = 500
  const batches = []
  for (let i = 0; i + B <= Math.min(n, 100_000); i += B) batches.push(queries.slice(i, i + B))
  const out = new Float64Array(B)
  const tsBatch = await nsOp(() => {
    for (const b of batches) for (let j = 0; j < B; j++) out[j] = map.get(b[j]) ?? -1
  }, batches.length * B)
  for (const [name, core] of scaleCores) {
    for (const interleaved of [false, true]) {
      const wBatch = await nsOp(() => {
        for (const b of batches) {
          const v = lookupBatch(core, b, { interleaved })
          for (let j = 0; j < B; j++) out[j] = v[j]
        }
      }, batches.length * B)
      const how = interleaved ? "Core.encodeStrings interleaved" : "columnar, one encodeInto"
      results.add({
        n,
        metric: `lookup_batch 500 ids, per id (${name}; ${how})`,
        ts: tsBatch,
        wasm: wBatch,
        unit: "ns",
      })
    }
  }

  // result lists: 20 and n ordinals as a Uint32Array view (and mapped back to id strings) vs the
  // string[] a TS query returns (the same ids, reverse insertion order)
  for (const k of [20, n]) {
    const reps = k === 20 ? 200_000 : RUNS
    const tsList = await nsOp(() => {
      for (let r = 0; r < reps; r++) {
        const a = new Array(k)
        for (let j = 0; j < k; j++) a[j] = ids[n - 1 - j]
        sink += a.length
      }
    }, reps)
    for (const [name, core] of scaleCores) {
      const view = await nsOp(() => {
        for (let r = 0; r < reps; r++) sink += sliceOrdinals(core, k).length
      }, reps)
      const mapped = await nsOp(() => {
        for (let r = 0; r < reps; r++) {
          const v = sliceOrdinals(core, k)
          const a = new Array(v.length)
          for (let j = 0; j < v.length; j++) a[j] = ids[v[j]]
          sink += a.length
        }
      }, reps)
      const unit = k === 20 ? "ns" : "µs"
      const f = k === 20 ? 1 : 1e-3
      results.add({
        n,
        metric: `result of ${k === n ? "n" : k} ids as Uint32Array view (${name}; ts = string[] build)`,
        ts: tsList * f,
        wasm: view * f,
        unit,
      })
      results.add({
        n,
        metric: `result of ${k === n ? "n" : k} ids, view + ordinal->string map (${name})`,
        ts: tsList * f,
        wasm: mapped * f,
        unit,
      })
    }
  }
  globalThis.__sink = sink
  map = undefined
  for (const [, core] of scaleCores) core.x.probe_reset(0)
}

// ---- PSS: 4 threads with one shared region vs 4 private copies (child processes) --------------------
{
  const run = (mode) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(here, "runtime.mjs"), "--pss-child", mode, "--region-mb", String(REGION_MB)],
        {
          encoding: "utf8",
          maxBuffer: 1 << 20,
        },
      ),
    )
  const none = run("none")
  const p = run("private")
  const s = run("shared")
  const mb = (b) => b / 2 ** 20
  results.add({
    n: 0,
    metric: `PSS main + 3 workers, no region (baseline)`,
    ts: mb(none.mem.pss),
    wasm: mb(none.mem.pss),
    unit: "MB",
  })
  results.add({
    n: 0,
    metric: `PSS main + 3 workers, ${REGION_MB} MB region (ts = 4 private copies, wasm = 1 shared)`,
    ts: mb(p.mem.pss),
    wasm: mb(s.mem.pss),
    unit: "MB",
    rssPrivate: mb(p.mem.rss),
    rssShared: mb(s.mem.rss),
  })
}
console.log(`wrote ${path.relative(process.cwd(), results.file)}`)
