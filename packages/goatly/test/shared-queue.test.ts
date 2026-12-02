import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { serialize } from "node:v8"
import { Worker } from "node:worker_threads"
import { beforeAll, describe, expect, it } from "vitest"
import { SEAT } from "../src/node/build/sched-record"

/**
 * The shared work queue of the query workers (an experiment, docs/experiments-wasm-scheduling.md):
 * @goatly/wasm's loader of crate/src/sched.rs, with real worker threads on one shared memory. The
 * builds that use it are the e2e tests of the query workers: every build with workers takes its
 * pages from the queue.
 */

const wasmPkg = path.resolve(import.meta.dirname, "../../goatly-wasm")
const ready =
  fs.existsSync(path.join(wasmPkg, "dist/index.js")) &&
  fs.existsSync(path.join(wasmPkg, "dist/goatly-data.wasm"))

/** a thread that takes batches until the queue is empty (or its seat is stopped) */
const takerSource = `
const { parentPort, workerData } = require("node:worker_threads")
const { deserialize } = require("node:v8")
import(workerData.lib).then(({ attachSched }) => {
  const seat = attachSched(workerData.sched).open(workerData.run, workerData.seat)
  const took = []
  for (;;) {
    const level = seat.take(workerData.rung, workerData.max)
    if (level < 0) break
    for (const i of seat.claim) took.push([i, level, deserialize(seat.item(i)).page.path])
    if (workerData.hold) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
  }
  parentPort.postMessage(took)
})
`

describe.skipIf(!ready && !process.env.CI)("the shared work queue", () => {
  let lib: typeof import("@goatly/wasm")
  let module: WebAssembly.Module

  beforeAll(async () => {
    lib = await import("@goatly/wasm")
    module = lib.loadDataModule()!
  })

  const items = (n: number) =>
    Array.from({ length: n }, (_, i) => serialize({ page: { path: `/p${i}/` } }))
  type Took = Array<[number, number, string]>
  const taker = (
    host: import("@goatly/wasm").SchedHost,
    run: import("@goatly/wasm").SchedRun,
    options: { rung?: number; max?: number[]; hold?: boolean } = {},
  ) => {
    const seat = run.seat()!
    const sched = host.workerData()
    const worker = new Worker(takerSource, {
      eval: true,
      workerData: {
        lib: pathToFileURL(path.join(wasmPkg, "dist/index.js")).href,
        sched,
        run: run.data,
        seat,
        rung: options.rung ?? 0,
        max: options.max ?? [50, 10, 1],
        hold: options.hold,
      },
    })
    const took = new Promise<Took>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    })
    return { seat, worker, took, release: () => host.releaseWorker(sched) }
  }

  it("has the record layout goatly reads and writes", () => {
    for (const [name, slot] of Object.entries(SEAT))
      expect(lib.SchedRecord[name as keyof typeof SEAT], name).toBe(slot)
  })

  it("hands every item to exactly one of the threads that take at the same time", async () => {
    const host = lib.createSchedHost({ module })
    const run = host.start(items(20_000))
    const takers = [7, 13, 50, 64].map((n) => taker(host, run, { max: [n, 10, 1] }))
    const took = await Promise.all(takers.map((t) => t.took))
    const seen = new Uint8Array(20_000)
    for (const list of took)
      for (const [i, level, pagePath] of list) {
        seen[i]!++
        expect(level).toBe(0)
        expect(pagePath).toBe(`/p${i}/`)
      }
    expect(seen.every((n) => n === 1)).toBe(true)
    expect(run.pending()).toBe(0)
    // (each thread holds what it took until the main thread says it is done)
    expect(takers.map((t) => run.held(t.seat).length)).toEqual(took.map((list) => list.length))
    for (const t of takers) t.release()
    run.free()
  })

  it("holds back the pages that are only rendered, and gives a stopped seat nothing", async () => {
    const host = lib.createSchedHost({ module })
    const run = host.start(items(100))
    run.setBarrier(40)
    const first = taker(host, run)
    expect((await first.took).map(([i]) => i)).toEqual(Array.from({ length: 40 }, (_, i) => i))
    expect(run.pending()).toBe(60)
    const stopped = run.seat()!
    expect(run.stop(stopped)).toBe(true)
    run.setBarrier(100)
    const second = taker(host, run)
    expect((await second.took).length).toBe(60)
    expect(run.held(stopped)).toEqual([])
    run.free()
  })

  it("builds a stopped thread's pages again: its batch in smaller ones, by a worker of the rung", async () => {
    const host = lib.createSchedHost({ module })
    const run = host.start(items(30))
    const dead = taker(host, run, { max: [10, 10, 1] })
    await dead.took
    // (the main thread: the worker is gone – its last claim was in flight, the rest it kept)
    expect(run.stop(dead.seat)).toBe(true)
    const record = run.record(dead.seat)
    expect(Atomics.load(record, lib.SchedRecord.STOP)).toBe(1)
    const held = run.held(dead.seat)
    expect(held.length).toBe(30)
    for (const i of held) run.requeue(i, i < 5 ? 1 : 0)
    expect(run.held(dead.seat)).toEqual([])
    expect(run.pending()).toBe(30)
    // level 1 waits for a worker of rung 1 while one is alive
    run.setMinRung(1, 1)
    const low = taker(host, run, { rung: 0, max: [50, 2, 1] })
    expect((await low.took).map(([i, level]) => [i, level])).toEqual(
      Array.from({ length: 25 }, (_, k) => [k + 5, 0]),
    )
    const high = taker(host, run, { rung: 1, max: [50, 2, 1] })
    expect((await high.took).map(([i, level]) => [i, level])).toEqual(
      [0, 1, 2, 3, 4].map((i) => [i, 1]),
    )
    // (a take that finds nothing leaves no claim in flight)
    expect(run.claim(high.seat)).toEqual([])
    for (let i = 0; i < 30; i++) run.done(i)
    expect(run.unowned()).toEqual([])
    expect(run.held(low.seat)).toEqual([])
    run.free()
  })

  it("loses no page when a thread is terminated while it takes", async () => {
    const host = lib.createSchedHost({ module })
    const total = 5_000
    const run = host.start(items(total))
    // (one item per take, a pause after each: terminated somewhere in its loop)
    const victim = taker(host, run, { max: [1, 1, 1], hold: true })
    victim.took.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 100))
    run.stop(victim.seat)
    const first = run.held(victim.seat)
    for (const i of first) run.requeue(i, 0)
    await victim.worker.terminate()
    // (once the thread is gone: what a take that raced with the stop claimed)
    const late = run.held(victim.seat)
    for (const i of late) run.requeue(i, 0)
    expect(first.length).toBeGreaterThan(0)
    const rest = taker(host, run)
    const took = await rest.took
    expect(took.length).toBe(total)
    expect(new Set(took.map(([i]) => i)).size).toBe(total)
    run.free()
  })
})
