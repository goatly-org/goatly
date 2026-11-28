// Parity / feasibility checks of lg-runtime (the shared-memory gate), on real createNodeId ids.
//   node bench/runtime-parity.mjs [--n 400000]      bun bench/runtime-parity.mjs [--n 400000]
// 1. private and shared builds give identical probe_lookup results for n ids (+ misses) vs a JS
//    Map; a worker reading the main thread's shared table agrees too
// 2. 4 threads (main + 3 workers) on one shared memory: 1M concurrent allocations (alloc_stress),
//    and memory growth while the workers read through refreshed views (no torn reads)
// 3. after seal(g) a worker sees exactly gen g; later unsealed writes stay invisible
// Writes bench/results/runtime-parity-<runtime>.json.
import fs from "node:fs"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { loadCore, probeInsert, makeLookup, lookupBatch } from "../src/runtime.mjs"
import { lg, opt } from "./lib.mjs"

const runtime =
  typeof process.versions.bun === "string"
    ? `bun-${process.versions.bun}`
    : `node-${process.version}`
const N = Number(opt("--n", 400000))
const workerFile = new URL("./runtime-worker.mjs", import.meta.url)
const { createNodeId } = await import(lg("node/utils/create-node-id.js"))

const report = { runtime, n: N, tests: {} }
const record = (name, pass, details) => {
  report.tests[name] = { pass, ...details }
  console.log(`${pass ? "PASS" : "FAIL"} ${name} ${JSON.stringify(details)}`)
}

const C = { PHASE: 0, ACK: 1, PTR: 2, LEN: 3, SEQ: 4, STOP: 5, ERR: 6 }
function runWorker(data) {
  const w = new Worker(workerFile, { workerData: data })
  const done = new Promise((resolve, reject) => {
    w.on("message", (m) => m.done && (m.error ? reject(new Error(m.error)) : resolve(m.result)))
    w.on("error", reject)
  })
  return { w, done }
}
async function waitAcks(ctl, n, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs
  while (Atomics.load(ctl, C.ACK) < n) {
    if (Date.now() > end)
      throw new Error(`timeout waiting for ${n} acks (have ${Atomics.load(ctl, C.ACK)})`)
    await new Promise((r) => setTimeout(r, 1))
  }
}
const setPhase = (ctl, p) => {
  Atomics.store(ctl, C.PHASE, p)
  Atomics.notify(ctl, C.PHASE)
}

// ---- 1. probe_lookup parity --------------------------------------------------------------------
const ids = Array.from({ length: N }, (_, i) => createNodeId(`Post-${i}`))
const misses = Array.from({ length: 20000 }, (_, i) => createNodeId(`Tag-${i}`))
const map = new Map(ids.map((id, i) => [id, i]))
const queries = [...ids, ...misses, "", "not-an-id"]
const expect = queries.map((q) => map.get(q) ?? -1)

const cores = {}
for (const shared of [false, true]) {
  const name = shared ? "shared" : "private"
  try {
    const core = loadCore({ shared })
    probeInsert(core, ids)
    cores[name] = core
    const lookup = makeLookup(core)
    let bad = 0
    for (let i = 0; i < queries.length; i++) if (lookup(queries[i]) !== expect[i]) bad++
    // the batch path too (500 per crossing)
    let badBatch = 0
    for (const interleaved of [false, true])
      for (let i = 0; i < queries.length; i += 500) {
        const out = lookupBatch(core, queries.slice(i, i + 500), { interleaved })
        for (let j = 0; j < out.length; j++) if (out[j] !== expect[i + j]) badBatch++
      }
    record(`1.probe_lookup.${name}`, bad === 0 && badBatch === 0, {
      checked: queries.length,
      bad,
      badBatch,
    })
  } catch (e) {
    record(`1.probe_lookup.${name}`, false, { error: String(e.message ?? e) })
  }
}
if (cores.private && cores.shared) {
  const a = makeLookup(cores.private)
  const b = makeLookup(cores.shared)
  let diff = 0
  for (const q of queries) if (a(q) !== b(q)) diff++
  record("1.probe_lookup.private=shared", diff === 0, { diff })
}

// edge cases through the columnar packing, strictly vs Map semantics (both builds):
// non-ASCII, emoji, lone surrogates (distinct from their U+FFFD spelling: WTF-8), a surrogate pair
// split across two ADJACENT ids of one batch (the joined encodeInto would fuse it), empty ids,
// duplicates (dense ordinal of the first occurrence, as a Map of distinct ids), ids longer than
// the old 4 KiB single-lookup window (truncated prefix must not hit), and an empty batch.
for (const shared of [false, true]) {
  const name = shared ? "shared" : "private"
  try {
    const core = loadCore({ shared })
    const long = "L".repeat(5000)
    const odd = [
      "é",
      "Post-ü-1",
      "😀-emoji",
      "lone-\ud800-surrogate",
      "lone-\ufffd-surrogate",
      "",
      "ascii",
      "日本語のID",
      "a\ud83d",
      "\ude00b",
      "x\udc00",
      "dup",
      "dup",
      "é",
      long.slice(0, 4096),
      long,
    ]
    probeInsert(core, odd)
    const m = new Map()
    for (const s of odd) if (!m.has(s)) m.set(s, m.size) // (dense ordinals of distinct ids)
    const probes = [
      ...odd,
      "e",
      "Post-u-1",
      "lone-\ud801-surrogate",
      "a\ud83d\ude00b",
      "a",
      long + "x",
      long.slice(0, 4097),
      "\ud800",
      "\udc00",
      "x\ud800",
    ]
    const want = probes.map((p) => m.get(p) ?? -1)
    const got = [...lookupBatch(core, probes)]
    const single = probes.map(makeLookup(core))
    const cached = probes.map(makeLookup(core, { refreshEachCall: false }))
    const empty = lookupBatch(core, []).length
    const eq = (a) => JSON.stringify(a) === JSON.stringify(want)
    record(
      `1.probe_lookup.edge-cases-columnar.${name}`,
      eq(got) && eq(single) && eq(cached) && empty === 0 && core.x.probe_bytes() > 0,
      {
        distinct: m.size,
        size: core.x.probe_hash_insert_cols(0),
        badBatch: got.filter((g, i) => g !== want[i]).length,
        badSingle: single.filter((g, i) => g !== want[i]).length,
        badCached: cached.filter((g, i) => g !== want[i]).length,
      },
    )
  } catch (e) {
    record(`1.probe_lookup.edge-cases-columnar.${name}`, false, { error: String(e.message ?? e) })
  }
}

// a worker reads the table the main thread built in the shared memory
if (cores.shared) {
  try {
    const sample = queries.filter((_, i) => i % 37 === 0)
    const core = cores.shared
    const data = core.workerData(1)
    const r = await runWorker({
      task: "probeRead",
      core: data,
      ids: sample,
      expect: sample.map((q) => map.get(q) ?? -1),
    }).done
    core.releaseWorker(data)
    record("1.probe_lookup.shared-worker-reads-main-table", r.bad === 0, r)
  } catch (e) {
    record("1.probe_lookup.shared-worker-reads-main-table", false, {
      error: String(e.message ?? e),
    })
  }
}

// ---- 2. 4 threads on one shared memory ----------------------------------------------------------
async function allocStress() {
  const core = loadCore({ shared: true })
  const ctl = new Int32Array(new SharedArrayBuffer(64))
  const before = core.bytesInUse()
  const slots = [1, 2, 3].map((s) => core.workerData(s))
  const per = 250000
  const ws = slots.map((data, i) =>
    runWorker({
      task: "alloc",
      core: data,
      ctl: ctl.buffer,
      count: per,
      seed: 11 + i,
      tag: 0x41 + i,
    }),
  )
  await waitAcks(ctl, 3)
  setPhase(ctl, 1)
  const mainBad = core.x.alloc_stress(per, 7, 0x40)
  const results = await Promise.all(ws.map((w) => w.done))
  for (const s of slots) core.releaseWorker(s)
  const bad = mainBad + results.reduce((a, r) => a + r.bad, 0)
  const leaked = core.bytesInUse() - before
  record("2.alloc_stress.4-threads-1M", bad === 0 && leaked < 65536, {
    allocations: per * 4,
    corrupted: bad,
    inUseDelta: leaked,
    committedMb: +(core.bytesCommitted() / 2 ** 20).toFixed(1),
  })
}
async function growWhileReading() {
  const core = loadCore({ shared: true })
  const ctl = new Int32Array(new SharedArrayBuffer(64))
  const fixedPtr = core.x.grow_test(16)
  const slots = [1, 2, 3].map((s) => core.workerData(s))
  const pagesBefore = core.memory.buffer.byteLength / 65536
  const ws = slots.map((data) =>
    runWorker({ task: "growRead", core: data, ctl: ctl.buffer, fixedPtr, fixedLen: 16 * 65536 }),
  )
  await waitAcks(ctl, 3)
  // grow ~400 MB in 32 steps of 12.5 MB, publishing each new region
  let seq = 0
  for (let i = 0; i < 32; i++) {
    const ptr = core.x.grow_test(200)
    Atomics.store(ctl, C.PTR, ptr | 0)
    Atomics.store(ctl, C.LEN, 200 * 65536)
    Atomics.store(ctl, C.SEQ, ++seq)
    await new Promise((r) => setTimeout(r, 2))
  }
  await new Promise((r) => setTimeout(r, 20))
  Atomics.store(ctl, C.STOP, 1)
  const results = await Promise.all(ws.map((w) => w.done))
  const pagesAfter = core.memory.buffer.byteLength / 65536
  core.x.grow_free()
  const torn = results.reduce((a, r) => a + r.torn, 0)
  record("2.grow-while-reading", torn === 0 && results.every((r) => r.reads > 0), {
    pagesBefore,
    pagesAfter,
    workers: results,
  })
}
async function sealIsolation() {
  const core = loadCore({ shared: true })
  const x = core.x
  const ctl = new Int32Array(new SharedArrayBuffer(64))
  const mul = 1000003
  const size = 100000
  const slots = [1, 2, 3].map((s) => core.workerData(s))
  const ws = slots.map((data) => runWorker({ task: "seal", core: data, ctl: ctl.buffer, mul }))
  x.kv_reset(size)
  x.kv_fill(1, mul)
  x.seal(1)
  setPhase(ctl, 1)
  await waitAcks(ctl, 3)
  x.kv_fill(2, mul) // unsealed
  x.kv_put(0, 0xdead)
  x.kv_put(0, 2 * mul)
  setPhase(ctl, 2)
  await waitAcks(ctl, 6)
  const sealedBefore = x.sealed_gen()
  x.seal(2)
  setPhase(ctl, 3)
  await waitAcks(ctl, 9)
  setPhase(ctl, 4)
  let freed = 0
  for (let g = 3; g <= 200; g++) {
    x.kv_fill(g, mul)
    freed += x.seal(g)
    if (g % 20 === 0) await new Promise((r) => setTimeout(r, 1))
  }
  Atomics.store(ctl, C.STOP, 1)
  const results = await Promise.all(ws.map((w) => w.done))
  x.kv_fill(201, mul)
  freed += x.seal(201)
  const errors = results.flatMap((r) => r.errors)
  record("3.seal-isolation", errors.length === 0 && sealedBefore === 1 && x.retired_count() === 0, {
    errors: errors.slice(0, 5),
    pins: results.map((r) => r.pins),
    lastSeen: results.map((r) => r.last),
    freedSnapshots: freed,
    retiredLeft: x.retired_count(),
  })
}
for (const [name, fn] of [
  ["2.alloc_stress.4-threads-1M", allocStress],
  ["2.grow-while-reading", growWhileReading],
  ["3.seal-isolation", sealIsolation],
]) {
  try {
    await fn()
  } catch (e) {
    record(name, false, { error: String(e.message ?? e) })
  }
}

const file = path.join(
  import.meta.dirname,
  "results",
  `runtime-parity-${runtime.split("-")[0]}.json`,
)
fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file, JSON.stringify(report, null, 1))
const failed = Object.values(report.tests).filter((t) => !t.pass).length
console.log(
  `${runtime}: ${Object.keys(report.tests).length - failed} passed, ${failed} failed -> ${path.relative(process.cwd(), file)}`,
)
process.exit(failed ? 1 : 0)
