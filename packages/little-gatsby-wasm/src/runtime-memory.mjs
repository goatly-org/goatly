// WASM memory accounting for the memory governor (documented, NOT wired into little-gatsby).
//
// WASM linear memory is invisible to V8's heap statistics and to `resourceLimits`, and it never
// shrinks. Today (packages/little-gatsby/src):
// - memory-governor.ts: `WorkerControl = { BUDGET: 0, HEAP: 1, LIVE: 2, BEAT: 3 }`, CONTROL_SLOTS 4
//   – a worker stores its heap MB in HEAP after every query/render chunk; the main thread's
//   governor reads it to shrink budgets / stop workers;
// - utils/memory.ts heapRatio(budgetMb): used_heap_size / min(heap_size_limit, budget).
// Integration proposal:
// - a 5th slot `WorkerControl.WASM = 4` (CONTROL_SLOTS 5): the worker stores
//   `wasmMb(cores)` next to HEAP (same cadence, one Atomics.store);
// - the governor counts HEAP + WASM against the worker's budget (`budgetRatio` below). The V8
//   heap-limit check (heapRatio against heap_size_limit) stays as it is: WASM bytes don't count
//   towards V8's limit, so a worker can't OOM V8 because of them;
// - shared mode: the shared memory is counted ONCE, by its owner (the main thread), not by every
//   attached worker: a thread's share of the shared heap is not separable, so attached workers
//   report 0 and the main thread reports the committed size.
// - releasing WASM memory = resetting a generation (drop tables, seal a new one); committed bytes
//   stay (memory.grow is one-way), so the governor should look at committed, not in-use.

export const WORKER_CONTROL_WASM = 4
export const CONTROL_SLOTS_WITH_WASM = 5
const MB = 1024 * 1024

/**
 * the WASM bytes of this thread's cores: `committed` – linear memory size (what the process pays:
 * RSS once touched), `inUse` – live allocator bytes. Shared cores are counted only on the thread
 * that created the memory (`core.mode === "shared" && core.slot !== undefined` = attached worker).
 * @param {Iterable<any>} cores
 */
export function wasmBytes(cores) {
  let committed = 0
  let inUse = 0
  const seen = new Set()
  for (const core of cores) {
    const attached = core.mode === "shared" && core.slot !== undefined
    if (attached || seen.has(core.memory)) continue
    seen.add(core.memory)
    committed += core.bytesCommitted()
    inUse += core.bytesInUse()
  }
  return { committed, inUse }
}

/** MB to store in the WorkerControl.WASM slot */
export const wasmMb = (cores) => Math.round(wasmBytes(cores).committed / MB)

/** stores this worker's WASM MB in its control word (next to the HEAP slot) */
export function publishWasmMb(ctl, cores) {
  if (ctl && ctl.length > WORKER_CONTROL_WASM)
    Atomics.store(ctl, WORKER_CONTROL_WASM, wasmMb(cores))
}

/**
 * (V8 used heap + WASM committed) / budget: what the governor's budget check would use. Without a
 * budget, null (the heap-limit check is heapRatio's job and excludes WASM).
 */
export function budgetRatio(budgetMb, heapUsedBytes, cores) {
  if (!budgetMb) return null
  return (heapUsedBytes + wasmBytes(cores).committed) / (budgetMb * MB)
}
