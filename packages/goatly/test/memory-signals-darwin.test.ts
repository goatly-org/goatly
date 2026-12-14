import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

/** the runs of vm_stat and sysctl: synchronous ones, and those in the background (still running) */
const runs = vi.hoisted(() => ({
  sync: 0,
  syncFails: false,
  background: [] as Array<{ file: string; done: (error: Error | null, out: string) => void }>,
  killed: 0,
  freePages: 100_000,
}))

vi.mock("node:child_process", () => {
  const vmStat = () =>
    [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      `Pages free:                               ${runs.freePages}.`,
      "Anonymous pages:                          10000.",
      "Pages purgeable:                              0.",
      "Pages wired down:                          5000.",
      "Pages occupied by compressor:              1000.",
      "",
    ].join("\n")
  const api = {
    execFileSync: () => {
      runs.sync++
      if (runs.syncFails) throw new Error("failed")
      return vmStat()
    },
    execFile: (file: string, ...rest: unknown[]) => {
      const callback = rest.at(-1) as (error: Error | null, out: string) => void
      const run = {
        file,
        done: (error: Error | null, out: string) =>
          callback(error, out || (file.endsWith("vm_stat") ? vmStat() : "2\n")),
      }
      runs.background.push(run)
      return { kill: () => runs.killed++ }
    },
  }
  return { ...api, default: api }
})

const platform = Object.getOwnPropertyDescriptor(process, "platform")!
let signals: typeof import("../src/node/utils/memory-signals")

/** the background runs that are waiting finish (vm_stat, then sysctl) */
const finish = () => {
  for (const run of runs.background.splice(0)) run.done(null, "")
}
const started = (name: string) => runs.background.filter((run) => run.file.endsWith(name)).length

beforeAll(() => Object.defineProperty(process, "platform", { ...platform, value: "darwin" }))
afterAll(() => Object.defineProperty(process, "platform", platform))
beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
  runs.sync = 0
  runs.syncFails = false
  runs.killed = 0
  runs.background.length = 0
  signals = await import("../src/node/utils/memory-signals")
})
afterEach(() => vi.useRealTimers())

describe("macOS: one vm_stat for every sampler of this process's memory", () => {
  it("two samplers share the background run; it stops when the last one closes", () => {
    const a = signals.createMemorySampler()
    const b = signals.createMemorySampler({ env: process.env })
    expect(started("vm_stat")).toBe(1)
    // before the first result: once synchronously, for both
    expect(a.sample().source).toBe("darwin")
    expect(b.sample().source).toBe("darwin")
    expect(runs.sync).toBe(1)
    finish() // vm_stat
    expect(started("sysctl")).toBe(1)
    finish() // sysctl: the next vm_stat in a second
    expect(a.sample()).toMatchObject({ pressureLevel: "warn", source: "darwin" })
    expect(b.sample().pressureLevel).toBe("warn")
    vi.advanceTimersByTime(999)
    expect(runs.background).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(started("vm_stat")).toBe(1)
    finish()
    finish()
    // one closes: the other one's samples go on
    a.close()
    a.close()
    vi.advanceTimersByTime(1000)
    expect(started("vm_stat")).toBe(1)
    b.close()
    expect(runs.killed).toBe(1)
    finish()
    vi.advanceTimersByTime(5000)
    expect(runs.background).toHaveLength(0)
    expect(runs.sync).toBe(1)
  })

  it("a single sample runs no vm_stat while the background run keeps the reading fresh", () => {
    const sampler = signals.createMemorySampler()
    finish()
    finish()
    sampler.sample()
    for (let i = 0; i < 5; i++) {
      expect(signals.sampleMemoryOnce()).toMatchObject({ source: "darwin", pressureLevel: "warn" })
      vi.advanceTimersByTime(250)
    }
    expect(runs.sync).toBe(0)
    // the event loop was kept from the background run's result: the reading is too old for a
    // single sample (not for the sampler's own, as before)
    vi.advanceTimersByTime(1000)
    expect(started("vm_stat")).toBe(1)
    expect(sampler.sample().ageMs).toBeGreaterThan(1500)
    expect(runs.sync).toBe(0)
    expect(signals.sampleMemoryOnce().ageMs).toBe(0)
    expect(runs.sync).toBe(1)
    // the background result arrives: it began before the synchronous one, which stays
    vi.advanceTimersByTime(5)
    finish()
    expect(sampler.sample().ageMs).toBe(5)
    sampler.close()
  })

  it("a sampler's first sample is no older than a single one, whatever another sampler left", () => {
    const first = signals.createMemorySampler()
    finish()
    finish()
    first.sample()
    // the event loop was busy for 4 s: the background run was not heard of
    vi.advanceTimersByTime(4000)
    runs.background.length = 0
    expect(first.sample().ageMs).toBe(4000)
    const second = signals.createMemorySampler()
    expect(started("vm_stat")).toBe(0)
    expect(second.sample().ageMs).toBe(0)
    expect(runs.sync).toBe(1)
    // (its next ones: any reading, like every sampler's)
    vi.advanceTimersByTime(2000)
    expect(second.sample().ageMs).toBe(2000)
    expect(runs.sync).toBe(1)
    first.close()
    second.close()
  })

  it("a vm_stat that fails: os.freemem(), one synchronous run per sampler, the loop goes on", () => {
    runs.syncFails = true
    const sampler = signals.createMemorySampler()
    for (const run of runs.background.splice(0)) run.done(new Error("failed"), "")
    expect(started("sysctl")).toBe(1)
    finish()
    expect(sampler.sample()).toMatchObject({ source: "os", ageMs: 0 })
    sampler.sample()
    expect(runs.sync).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(started("vm_stat")).toBe(1)
    // it works again: the reading of the background
    finish()
    expect(sampler.sample().source).toBe("darwin")
    // a reading too old for a single sample, and none to be had: the old one, with its age
    vi.advanceTimersByTime(5000)
    expect(signals.sampleMemoryOnce()).toMatchObject({ source: "darwin", ageMs: 5000 })
    sampler.close()
    // closed: it still samples (what was last read), and starts nothing
    expect(sampler.sample().source).toBe("darwin")
    expect(runs.sync).toBe(2)
  })

  it("other options than the process's: a sampler of its own", () => {
    const shared = signals.createMemorySampler()
    const own = signals.createMemorySampler({ env: {} })
    expect(started("vm_stat")).toBe(2)
    own.close()
    expect(runs.killed).toBe(1)
    shared.close()
    expect(runs.killed).toBe(2)
  })
})
