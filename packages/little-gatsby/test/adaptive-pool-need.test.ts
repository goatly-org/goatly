import { describe, expect, it } from "vitest"
import { createAdaptivePool } from "../src/node/build/query-workers"

describe("adaptive pool: what a worker needs", () => {
  it("starts more workers when the page queries run in WASM, the JS path's count without", () => {
    const adaptive = createAdaptivePool(
      32,
      { count: 1, perWorkerMb: 512, heap: { ladder: [], source: "default" } },
      // (6 GB of capacity less this process – whatever it uses, 0.1–1.5 GB: twice the reserve of
      // 512 MB left free and 512 MB for the main thread leave 2.5–4.4 GB, 3–6 workers of 640 MB,
      // 7–13 of 320 MB)
      { LITTLE_GATSBY_TEST_MEMORY: "6000" },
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
      // a run whose queries go to JS again: the JS path's need (this process's memory may have
      // changed a little since)
      expect(adaptive.queriesInWasm(false)).toBe(true)
      const again = adaptive.countNow(false)
      expect(again).toBeLessThan(wasm)
      expect(Math.abs(again - js)).toBeLessThanOrEqual(1)
    } finally {
      adaptive.close()
    }
  })
})
