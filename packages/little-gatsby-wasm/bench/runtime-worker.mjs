// The worker side of bench/runtime.mjs and bench/runtime-parity.mjs: one task per worker, chosen
// by workerData.task. workerData.core is what `core.workerData()` of the main thread returned.
import fs from "node:fs"
import { parentPort, workerData } from "node:worker_threads"
import { performance } from "node:perf_hooks"
import { attachCore } from "../src/runtime.mjs"

const d = workerData
/** control words shared with the main thread (see runtime-parity.mjs) */
const ctl = d.ctl ? new Int32Array(d.ctl) : undefined
const C = { PHASE: 0, ACK: 1, PTR: 2, LEN: 3, SEQ: 4, STOP: 5, ERR: 6 }

const pattern = (i) => (i * 31 + 7) & 0xff

function waitPhase(p) {
  while (Atomics.load(ctl, C.PHASE) < p) Atomics.wait(ctl, C.PHASE, Atomics.load(ctl, C.PHASE), 50)
}
function ack() {
  Atomics.add(ctl, C.ACK, 1)
  Atomics.notify(ctl, C.ACK)
}

const tasks = {
  /** instantiate time: the passed Module (attach) vs compiling the bytes again */
  instantiate() {
    // (a bare instantiation first, private only: shared needs the imports attachCore builds)
    let instantiateMs
    let t
    if (d.core.mode !== "shared") {
      t = performance.now()
      new WebAssembly.Instance(d.core.module, { env: { host_panic() {} } })
      instantiateMs = performance.now() - t
    }
    t = performance.now()
    const core = attachCore(d.core)
    const attachMs = performance.now() - t
    instantiateMs ??= core.instantiateMs
    core.x.lg_nop()
    core.detach()
    t = performance.now()
    const mod = new WebAssembly.Module(fs.readFileSync(d.wasmFile))
    const compileMs = performance.now() - t
    return { instantiateMs, attachMs, compileMs, mode: core.mode }
  },

  /** probe table built by the main thread, read from this worker (shared mode) */
  probeRead() {
    const core = attachCore(d.core)
    let bad = 0
    const u8 = () => core.u8
    const enc = new TextEncoder()
    for (let i = 0; i < d.ids.length; i++) {
      const { written } = enc.encodeInto(
        d.ids[i],
        u8().subarray(core.scratchIn, core.scratchIn + 256),
      )
      if (core.x.probe_lookup(core.scratchIn, written) !== d.expect[i]) bad++
    }
    return { bad, checked: d.ids.length }
  },

  /** concurrent allocator stress on the shared heap */
  alloc() {
    const core = attachCore(d.core)
    ack()
    waitPhase(1) // (start together)
    const bad = core.x.alloc_stress(d.count, d.seed, d.tag)
    core.detach()
    return { bad }
  },

  /**
   * reads through refreshed views while the main thread grows the memory: a fixed region (from
   * before the growth) and each newly published region (PTR/LEN, bumped SEQ) must show the
   * pattern; a region beyond the view's length is a refresh case, not an error
   */
  growRead() {
    const core = attachCore(d.core)
    ack()
    let reads = 0
    let torn = 0
    let refreshes = 0
    let seen = 0
    const check = (ptr, len) => {
      let u8 = core._u8
      if (ptr + len > u8.length) {
        core.refresh()
        refreshes++
        u8 = core._u8
        if (ptr + len > u8.length) {
          torn++ // (published but not visible after a refresh: would be a real error)
          return
        }
      }
      for (let i = 0; i < len; i += 4093) if (u8[ptr + i] !== pattern(i)) torn++
      reads++
    }
    while (!Atomics.load(ctl, C.STOP)) {
      check(d.fixedPtr, d.fixedLen)
      const seq = Atomics.load(ctl, C.SEQ)
      if (seq !== seen) {
        // (PTR/LEN are written before SEQ: an Atomics.load of SEQ orders the reads after them)
        check(Atomics.load(ctl, C.PTR) >>> 0, Atomics.load(ctl, C.LEN) >>> 0)
        seen = seq
      }
    }
    return { reads, torn, refreshes }
  },

  /** sealed generations: see runtime-parity.mjs test 3 */
  seal() {
    const core = attachCore(d.core)
    const x = core.x
    const errors = []
    waitPhase(1) // gen 1 sealed
    if (x.pin() !== 1) errors.push(`pin: ${x.pinned_gen()} (want 1)`)
    ack()
    waitPhase(2) // main wrote gen-2 values into staging, unsealed
    if (x.pinned_gen() !== 1 || x.kv_check(1, d.mul) !== 0)
      errors.push(
        `unsealed writes visible: gen ${x.pinned_gen()} mismatches ${x.kv_check(1, d.mul)}`,
      )
    ack()
    waitPhase(3) // gen 2 sealed: still pinned to 1 until re-pin
    if (x.kv_check(1, d.mul) !== 0) errors.push("pinned gen 1 changed after seal(2)")
    if (x.pin() !== 2 || x.kv_check(2, d.mul) !== 0)
      errors.push("re-pin did not give exactly gen 2")
    ack()
    waitPhase(4) // stress: main seals 3.. while we re-pin
    let last = 2
    let pins = 0
    while (!Atomics.load(ctl, C.STOP)) {
      const g = x.pin()
      pins++
      if (g < last) errors.push(`generation went back ${last} -> ${g}`)
      const bad = x.kv_check(g, d.mul)
      if (bad) errors.push(`gen ${g}: ${bad} entries of another generation`)
      last = g
      if (errors.length > 10) break
    }
    core.detach()
    return { errors, pins, last }
  },

  /** PSS: private – an own region of the same size; shared – touch the main thread's region */
  pss() {
    const core = attachCore(d.core)
    let sum
    if (core.mode === "private") {
      const ptr = core.x.grow_test(d.pages)
      sum = core.x.region_sum(ptr, d.pages * 65536)
    } else sum = core.x.region_sum(d.ptr, d.pages * 65536)
    parentPort.postMessage({ ready: true, sum })
    // (stay alive with the memory mapped until the main thread measured)
    return new Promise((resolve) => parentPort.once("message", () => resolve({ sum })))
  },
}

try {
  const result = await tasks[d.task]()
  parentPort.postMessage({ done: true, result })
} catch (e) {
  parentPort.postMessage({ done: true, error: String(e?.stack ?? e) })
}
