#!/usr/bin/env node
// Measures what handing a batch of pages to a query worker costs, three ways (an experiment, see
// docs/experiments-wasm-scheduling.md in the repository):
//   1. the shared work queue of crate/src/sched.rs: a `take` (a call into WASM) and decoding the
//      items it claimed from the shared memory
//   2. the same queue written in JS on a SharedArrayBuffer (Atomics), without WASM
//   3. the message protocol: the main thread posts the items, the worker replies (an idle main
//      thread: the best case of a round trip)
//
//   node scripts/bench-sched.mjs [items] [batch]      (after `pnpm build`)
import { deserialize, serialize } from "node:v8"
import { Worker } from "node:worker_threads"
import { attachSched, createSchedHost, loadDataModule } from "../dist/index.js"

const ITEMS = Number(process.argv[2] ?? 100_000)
const BATCH = Number(process.argv[3] ?? 50)
const workItem = (i) => ({
  page: {
    path: `/blog/post-${i}/`,
    component: "/site/src/templates/post.jsx",
    componentPath: "/site/src/templates/post.jsx",
    componentChunkName: "component---src-templates-post-jsx",
    context: {
      id: `post-${i}`,
      slug: `post-${i}`,
      previous: `post-${i - 1}`,
      next: `post-${i + 1}`,
    },
    matchPath: undefined,
  },
  previous: "0123456789abcdef0123456789abcdef",
})
const items = Array.from({ length: ITEMS }, (_, i) => workItem(i))
const ns = (ms, n) => `${((ms * 1e6) / n).toFixed(0)} ns`
const us = (ms, n) => `${((ms * 1e3) / n).toFixed(1)} µs`
const median = (runs) => runs.sort((a, b) => a - b)[runs.length >> 1]
const repeat = (f, n = 5) => median(Array.from({ length: n }, f))

const module = loadDataModule()
if (!module) throw new Error("dist/goatly-data.wasm is missing: pnpm build")
const host = createSchedHost({ module })
const encoded = items.map((item) => serialize(item))
const bytes = encoded.reduce((n, b) => n + b.length, 0)
console.log(
  `${ITEMS} items of ${(bytes / ITEMS).toFixed(0)} bytes, batches of ${BATCH} (node ${process.version})`,
)

// ---- 1. the queue in WASM ---------------------------------------------------------------------
const sched = attachSched(host.workerData())
{
  const takes = Math.ceil(ITEMS / BATCH)
  const takeOnly = repeat(() => {
    const run = host.start(encoded)
    const seat = sched.open(run.data, run.seat())
    const t = performance.now()
    while (seat.take(0, [BATCH, 10, 1]) >= 0);
    const ms = performance.now() - t
    run.free()
    return ms
  })
  const withItems = repeat(() => {
    const run = host.start(encoded)
    const seat = sched.open(run.data, run.seat())
    const t = performance.now()
    let n = 0
    while (seat.take(0, [BATCH, 10, 1]) >= 0)
      for (const i of seat.claim) n += deserialize(seat.item(i)).page.path.length
    const ms = performance.now() - t
    run.free()
    return ms
  })
  console.log(
    `shared queue (WASM): take ${ns(takeOnly, takes)} a batch (${ns(takeOnly, ITEMS)} an item); with its items decoded ${us(withItems, takes)} a batch`,
  )
}

// ---- 2. the same queue in JS (Atomics on a SharedArrayBuffer) ---------------------------------
{
  const takes = Math.ceil(ITEMS / BATCH)
  const takeOnly = repeat(() => {
    const owner = new Uint16Array(new SharedArrayBuffer(2 * ITEMS))
    const cursor = new Uint32Array(new SharedArrayBuffer(4))
    const claim = new Uint32Array(64)
    const take = (seat, max) => {
      let i = Atomics.load(cursor, 0)
      let n = 0
      while (n < max && i < ITEMS) {
        if (Atomics.compareExchange(owner, i, 0, seat) === 0) claim[n++] = i
        i++
      }
      // (fetch_max: only forward)
      for (let seen = Atomics.load(cursor, 0); seen < i;) {
        const was = Atomics.compareExchange(cursor, 0, seen, i)
        if (was === seen) break
        seen = was
      }
      return n
    }
    const t = performance.now()
    while (take(1, BATCH) > 0);
    return performance.now() - t
  })
  console.log(
    `shared queue (JS Atomics): take ${ns(takeOnly, takes)} a batch (${ns(takeOnly, ITEMS)} an item)`,
  )
}

// ---- 3. threads taking at the same time --------------------------------------------------------
{
  const source = `
    const { parentPort, workerData } = require("node:worker_threads")
    import(workerData.lib).then(({ attachSched }) => {
      const seat = attachSched(workerData.sched).open(workerData.run, workerData.seat)
      parentPort.postMessage("ready")
      parentPort.once("message", () => {
        const t = performance.now()
        let takes = 0
        while (seat.take(0, [${BATCH}, 10, 1]) >= 0) takes++
        parentPort.postMessage({ ms: performance.now() - t, takes, misses: Atomics.load(seat.record, 7) })
      })
    })`
  const run = host.start(encoded)
  const workers = await Promise.all(
    [1, 2, 3].map(async () => {
      const worker = new Worker(source, {
        eval: true,
        workerData: {
          lib: new URL("../dist/index.js", import.meta.url).href,
          sched: host.workerData(),
          run: run.data,
          seat: run.seat(),
        },
      })
      await new Promise((resolve) => worker.once("message", resolve))
      return worker
    }),
  )
  const results = await Promise.all(
    workers.map(
      (worker) =>
        new Promise((resolve) => {
          worker.once("message", resolve)
          worker.postMessage("go")
        }),
    ),
  )
  await Promise.all(workers.map((worker) => worker.terminate()))
  const takes = results.reduce((n, r) => n + r.takes, 0)
  const ms = results.reduce((n, r) => n + r.ms, 0)
  const misses = results.reduce((n, r) => n + r.misses, 0)
  console.log(
    `shared queue (WASM), 3 threads taking at once: ${ns(ms, takes)} a batch, ${misses} of ${ITEMS} items lost to another thread first`,
  )
  run.free()
}

// ---- 4. the message protocol ------------------------------------------------------------------
{
  // (the worker answers a batch like a query worker does: a record per page and the digests)
  const source = `
    const { parentPort } = require("node:worker_threads")
    parentPort.on("message", (msg) => {
      if (msg.type === "empty") return parentPort.postMessage({ type: "batch", id: msg.id })
      const queries = msg.items.map((item) => [item.page.path, "0123456789abcdef", ["post-1", "author-1"], ["Post"]])
      const digests = {}
      for (const item of msg.items) digests[item.page.path] = "0123456789abcdef0123456789abcdef"
      parentPort.postMessage({ type: "batch", id: msg.id, queries, render: { rendered: msg.items.length, skipped: 0, digests, errors: [] } })
    })`
  const worker = new Worker(source, { eval: true })
  const roundTrip = (msg) =>
    new Promise((resolve) => {
      worker.once("message", resolve)
      worker.postMessage(msg)
    })
  const batches = Math.min(2000, Math.ceil(ITEMS / BATCH))
  for (let i = 0; i < 200; i++) await roundTrip({ type: "empty", id: i })
  const empty = await (async () => {
    const t = performance.now()
    for (let i = 0; i < batches; i++) await roundTrip({ type: "empty", id: i })
    return performance.now() - t
  })()
  const full = await (async () => {
    const t = performance.now()
    for (let b = 0; b < batches; b++)
      await roundTrip({ type: "query", id: b, items: items.slice(b * BATCH, (b + 1) * BATCH) })
    return performance.now() - t
  })()
  // the same reply one way (the shared queue still sends every batch's results to the main thread)
  const oneWay = await (async () => {
    const t = performance.now()
    let seen = 0
    const all = new Promise((resolve) =>
      worker.on("message", () => {
        if (++seen === batches) resolve()
      }),
    )
    for (let b = 0; b < batches; b++)
      worker.postMessage({ type: "query", id: b, items: items.slice(b * BATCH, (b + 1) * BATCH) })
    await all
    return performance.now() - t
  })()
  await worker.terminate()
  console.log(
    `messages: a round trip ${us(empty, batches)} empty, ${us(full, batches)} with a batch of ${BATCH} items and its reply (idle main thread); the same batches without waiting for each reply: ${us(oneWay, batches)} a batch`,
  )
}

// ---- 5. the decision logic as it is (TypeScript), and what a call into WASM costs at least ----
{
  const run = host.start(encoded.slice(0, 16))
  const seat = sched.open(run.data, run.seat())
  const N = 2_000_000
  const crossing = repeat(() => {
    const t = performance.now()
    for (let i = 0; i < N; i++) run.pending()
    return performance.now() - t
  })
  void seat
  run.free()
  console.log(`a call into WASM that returns a number: ${ns(crossing, N)}`)
  try {
    const { createMemoryGovernor } = await import("../../goatly/dist/node/build/memory-governor.js")
    const { createHeapGuard } = await import("../../goatly/dist/node/utils/memory.js")
    const worker = (id) => ({
      id,
      starting: false,
      retiring: false,
      heapMb: 300 + 40 * id,
      liveMb: 200 + 40 * id,
      bufferedMb: 0,
      budgetMb: 1024,
      capMb: 3600,
      unit: "query",
      finalAttempt: false,
    })
    const workers = [0, 1, 2, 3, 4, 5, 6, 7].map(worker)
    const steps = 200_000
    const governor = repeat(() => {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 8, needMb: 512 })
      const t = performance.now()
      for (let i = 0; i < steps; i++)
        g.step({
          t: 250 * i,
          sample: { availMb: 5000 + (i % 7) * 100, ownMb: 2000, limitMb: 30000, ageMs: 0 },
          bundlesReady: true,
          pending: 1000,
          queriedPerSec: 100,
          workers,
        })
      return performance.now() - t
    })
    let ratio = 0.3
    const batches = 2_000_000
    const guard = repeat(() => {
      const g = createHeapGuard({ release() {}, gc() {}, ratio: () => ratio, env: {} })
      const t = performance.now()
      for (let i = 0; i < batches; i++) {
        ratio = 0.3 + (i % 50) / 200
        g.afterBatch()
      }
      return performance.now() - t
    })
    console.log(
      `the memory governor's step with 8 workers (TypeScript): ${us(governor, steps)}, 4 times a second; the heap guard's check after a batch, below its thresholds (TypeScript): ${ns(guard, batches)}`,
    )
  } catch (e) {
    console.log(`(goatly's dist is not built: the decision logic was not timed – ${e.message})`)
  }
}
