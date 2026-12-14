import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** the runs of vm_stat and sysctl: synchronous ones, and those in the background (still running) */
const runs = vi.hoisted(() => ({
  sync: 0,
  syncFails: false,
  background: [] as Array<{ file: string; done: (error: Error | null, out: string) => void }>,
  killed: 0,
}))

vi.mock("node:child_process", () => {
  const vmStat = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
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
      return vmStat
    },
    execFile: (file: string, ...rest: unknown[]) => {
      const callback = rest.at(-1) as (error: Error | null, out: string) => void
      const run = {
        file,
        done: (error: Error | null, out: string) =>
          callback(error, out || (file.endsWith("vm_stat") ? vmStat : "2\n")),
      }
      runs.background.push(run)
      return {
        // (as Node does: the callback of a killed child is called with an error)
        kill: () => {
          runs.killed++
          runs.background.splice(runs.background.indexOf(run), 1)
          callback(new Error("killed"), "")
        },
      }
    },
  }
  return { ...api, default: api }
})

const darwin = { platform: "darwin" as const, env: {} }
let signals: typeof import("../src/node/utils/memory-signals")

/** the background runs that are waiting finish (vm_stat, then sysctl) */
const finish = () => {
  for (const run of runs.background.splice(0)) run.done(null, "")
}
const started = (name: string) => runs.background.filter((run) => run.file.endsWith(name)).length

beforeEach(async () => {
  // (the source of macOS is the module's: a new one for every test)
  vi.resetModules()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
  Object.assign(runs, { sync: 0, syncFails: false, killed: 0 })
  runs.background.length = 0
  signals = await import("../src/node/utils/memory-signals")
})
afterEach(() => vi.useRealTimers())

describe("macOS: one vm_stat for every sampler and single sample", () => {
  it("two samplers share the background run; it stops when the last one closes", () => {
    const a = signals.createMemorySampler(darwin)
    const b = signals.createMemorySampler(darwin)
    expect(started("vm_stat")).toBe(1)
    // before the first result: once synchronously, for both
    expect(a.sample().source).toBe("darwin")
    expect(b.sample().source).toBe("darwin")
    expect(runs.sync).toBe(1)
    finish() // vm_stat
    expect(started("sysctl")).toBe(1)
    finish() // sysctl: the next vm_stat in a second
    expect(a.sample().pressureLevel).toBe("warn")
    expect(b.sample().pressureLevel).toBe("warn")
    vi.advanceTimersByTime(999)
    expect(runs.background).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(started("vm_stat")).toBe(1)
    // one closes (twice): the other one's samples go on
    a.close()
    a.close()
    expect(runs.killed).toBe(0)
    b.close()
    expect(runs.killed).toBe(1)
    vi.advanceTimersByTime(5000)
    expect(runs.background).toHaveLength(0)
    expect(runs.sync).toBe(1)
  })

  it("closed while it waits for the next run, or while sysctl runs: nothing runs afterwards", () => {
    const waiting = signals.createMemorySampler(darwin)
    finish()
    finish()
    waiting.close()
    vi.advanceTimersByTime(5000)
    expect(runs.background).toHaveLength(0)

    const reading = signals.createMemorySampler(darwin)
    finish()
    expect(started("sysctl")).toBe(1)
    reading.close()
    vi.advanceTimersByTime(5000)
    expect(runs.background).toHaveLength(0)
    // (the pressure level is the background's: none without it)
    expect(signals.sampleMemoryOnce(darwin).pressureLevel).toBeUndefined()
  })

  it("a single sample runs no vm_stat while the background run keeps the reading fresh", () => {
    const sampler = signals.createMemorySampler(darwin)
    finish()
    finish()
    sampler.sample()
    for (let i = 0; i < 5; i++) {
      expect(signals.sampleMemoryOnce(darwin)).toMatchObject({ source: "darwin", ageMs: i * 250 })
      vi.advanceTimersByTime(250)
    }
    expect(runs.sync).toBe(0)
    // the event loop was kept from the background run's result: the reading is too old for a
    // single sample (not for the sampler's own, as before)
    vi.advanceTimersByTime(1000)
    expect(sampler.sample().ageMs).toBe(2250)
    expect(runs.sync).toBe(0)
    expect(signals.sampleMemoryOnce(darwin).ageMs).toBe(0)
    expect(runs.sync).toBe(1)
    // the background result arrives: it began before the synchronous one, which stays
    vi.advanceTimersByTime(5)
    finish()
    expect(sampler.sample().ageMs).toBe(5)
    sampler.close()
  })

  it("without a sampler: a single sample runs vm_stat when the last reading is too old, or when asked", () => {
    expect(signals.sampleMemoryOnce(darwin)).toMatchObject({ source: "darwin", ageMs: 0 })
    vi.advanceTimersByTime(1500)
    signals.sampleMemoryOnce(darwin)
    expect(runs.sync).toBe(1)
    expect(signals.sampleMemoryOnce({ ...darwin, fresh: true }).ageMs).toBe(0)
    expect(runs.sync).toBe(2)
    vi.advanceTimersByTime(1501)
    signals.sampleMemoryOnce(darwin)
    expect(runs.sync).toBe(3)
    expect(runs.background).toHaveLength(0)
  })

  it("a sampler's first sample is no older than a single one, whatever another sampler left", () => {
    const first = signals.createMemorySampler(darwin)
    finish()
    finish()
    first.sample()
    // the event loop was busy for 4 s: the background run was not heard of
    vi.advanceTimersByTime(4000)
    expect(first.sample().ageMs).toBe(4000)
    const second = signals.createMemorySampler(darwin)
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
    const sampler = signals.createMemorySampler(darwin)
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
    expect(signals.sampleMemoryOnce(darwin)).toMatchObject({ source: "darwin", ageMs: 5000 })
    expect(runs.sync).toBe(2)
    sampler.close()
  })
})
