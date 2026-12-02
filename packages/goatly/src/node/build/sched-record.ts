/**
 * The slots of a query worker's record in the shared work queue (an experiment, see
 * shared-queue.ts) that goatly reads and writes: `SchedRecord` of @goatly/wasm (crate/src/sched.rs),
 * repeated here because the worker and the pool must not load that package for it.
 */
export const SEAT = {
  STATE: 1,
  CLAIM_N: 2,
  UNIT_HEAP: 4,
  UNIT_BUDGET: 5,
  TAKES: 6,
  MISSES: 7,
  CLAIM: 9,
} as const
