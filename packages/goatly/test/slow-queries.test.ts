import { describe, expect, it } from "vitest"
import { sampleSlowQueries, type SampleClock } from "../src/node/build/slow-queries"

/** a clock the test moves: the thread works or waits for so many ms */
function fakeClock() {
  let active = 0
  let idle = 0
  const clock: SampleClock = {
    now: () => active + idle,
    loopUse: (since) => {
      const a = active - (since?.active ?? 0)
      const i = idle - (since?.idle ?? 0)
      return { active: a, idle: i, utilization: a + i ? a / (a + i) : 0 }
    },
  }
  return { clock, work: (ms: number) => (active += ms), wait: (ms: number) => (idle += ms) }
}

describe("sampleSlowQueries", () => {
  it("moves queries the main thread would work on for 10 s, after a second sample", () => {
    const { clock, work } = fakeClock()
    const sampler = sampleSlowQueries(clock)
    work(500)
    // (a sample lasts a second)
    expect(sampler.queryEnded(100)).toBeUndefined()
    work(500)
    // (the first sample: 500 ms a query × 99 left, but it may be a cold start)
    expect(sampler.queryEnded(99)).toBeUndefined()
    work(500)
    expect(sampler.queryEnded(98)).toBeUndefined()
    work(500)
    expect(sampler.queryEnded(97)).toBe(true)
  })

  it("keeps cheap queries", () => {
    const { clock, work } = fakeClock()
    const sampler = sampleSlowQueries(clock)
    for (let i = 0; i < 99; i++) {
      work(10)
      expect(sampler.queryEnded(400 - i)).toBeUndefined()
    }
    work(10)
    // (10 ms a query × 300 left)
    expect(sampler.queryEnded(300)).toBe(false)
  })

  it("keeps cheap queries after a slow first sample", () => {
    const { clock, work } = fakeClock()
    const sampler = sampleSlowQueries(clock)
    work(1500)
    expect(sampler.queryEnded(300)).toBeUndefined()
    for (let i = 0; i < 199; i++) {
      work(5)
      expect(sampler.queryEnded(299 - i)).toBeUndefined()
    }
    work(5)
    expect(sampler.queryEnded(100)).toBe(false)
  })

  it("keeps queries that take less than twice the first sample", () => {
    const { clock, work } = fakeClock()
    const sampler = sampleSlowQueries(clock)
    work(8000)
    expect(sampler.queryEnded(20)).toBeUndefined()
    work(1000)
    // (1 s a query × 12 left: over 10 s, under 2 × 8 s)
    expect(sampler.queryEnded(12)).toBe(false)
    const again = sampleSlowQueries(clock)
    work(8000)
    expect(again.queryEnded(20)).toBeUndefined()
    work(1000)
    expect(again.queryEnded(16)).toBe(true)
  })

  it("keeps queries that wait, and tells so before one ends", () => {
    const { clock, work, wait } = fakeClock()
    const sampler = sampleSlowQueries(clock)
    work(20)
    wait(100)
    // (too early to tell)
    expect(sampler.waits()).toBe(false)
    wait(180)
    expect(sampler.waits()).toBe(true)
    wait(700)
    work(20)
    // (the thread worked 40 ms of a second: 40 ms a query × 1000 left would be slow)
    expect(sampler.queryEnded(1000)).toBe(false)
  })

  it("does not take a thread that works for one that waits", () => {
    const { clock, work, wait } = fakeClock()
    const sampler = sampleSlowQueries(clock)
    work(200)
    wait(100)
    expect(sampler.waits()).toBe(false)
  })

  it("keeps all queries when the runtime reports no working time (Bun)", () => {
    let now = 0
    const sampler = sampleSlowQueries({
      now: () => now,
      loopUse: () => ({ active: 0, idle: 0, utilization: 0 }),
    })
    now = 300
    expect(sampler.waits()).toBe(true)
    now = 5000
    expect(sampler.queryEnded(1000)).toBe(false)
  })
})
