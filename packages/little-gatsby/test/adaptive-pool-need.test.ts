import { describe, expect, it } from "vitest"
import { createAdaptivePool } from "../src/node/build/query-workers"

describe("adaptive pool: what a worker needs", () => {
  it("starts more workers when the page queries run in WASM, the JS path's count without", () => {
    const adaptive = createAdaptivePool(
      8,
      { count: 1, perWorkerMb: 512, heap: { ladder: [], source: "default" } },
      // (3.3 GB of capacity less this process: the reserve 512 MB, twice it left free)
      { LITTLE_GATSBY_TEST_MEMORY: "3300" },
    )
    try {
      const js = adaptive.countNow(false)
      expect(adaptive.queriesInWasm(false)).toBe(false)
      expect(adaptive.queriesInWasm(true)).toBe(true)
      expect(adaptive.pool.governor.state).toBeUndefined()
      // (256 MB each to start with instead of 512)
      const wasm = adaptive.countNow(false)
      expect(wasm).toBeGreaterThan(js)
      expect(adaptive.queriesInWasm(true)).toBe(false)
      // a run whose queries go to JS again: the JS path's need
      expect(adaptive.queriesInWasm(false)).toBe(true)
      expect(adaptive.countNow(false)).toBe(js)
    } finally {
      adaptive.close()
    }
  })
})
