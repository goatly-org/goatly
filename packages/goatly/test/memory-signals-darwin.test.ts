import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** the runs of vm_stat and sysctl: synchronous ones, and those in the background (still running) */
const runs = vi.hoisted(() => ({
  /** what a synchronous vm_stat does, and how many ran */
  sync: "ok" as "ok" | "throws" | "garbage",
  syncRuns: 0,
  background: [] as Array<{ file: string; done: (error: Error | null, out: string) => void }>,
  killed: 0,
  /** killed ones, whose callbacks are still to come */
  late: [] as Array<{ done: (error: Error | null, out: string) => void }>,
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
      runs.syncRuns++
      if (runs.sync === "throws") throw new Error("failed")
      return runs.sync === "ok" ? vmStat : "garbage"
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
        // (as Node does: the callback of a killed child is called with an error – later)
        kill: () => {
          const at = runs.background.indexOf(run)
          if (at < 0) return
          runs.killed++
          runs.late.push(...runs.background.splice(at, 1))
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
/** the killed runs call back */
const hearKilled = () => {
  for (const run of runs.late.splice(0)) run.done(new Error("killed"), "")
}
const started = (name: string) => runs.background.filter((run) => run.file.endsWith(name)).length

beforeEach(async () => {
  // (the source of macOS is the module's: a new one for every test)
  vi.resetModules()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
  Object.assign(runs, { sync: "ok", syncRuns: 0, killed: 0 })
  runs.background.length = 0
  runs.late.length = 0
  signals = await import("../src/node/utils/memory-signals")
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("macOS: one background vm_stat for every sampler", () => {
  it("two samplers share the background run; it stops when the last one closes", () => {
    const a = signals.createMemorySampler(darwin)
    const b = signals.createMemorySampler(darwin)
    expect(started("vm_stat")).toBe(1)
    // before the first result: once synchronously, for both
    expect(a.sample().source).toBe("darwin")
    expect(b.sample().source).toBe("darwin")
    expect(runs.syncRuns).toBe(1)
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
    hearKilled()
    vi.advanceTimersByTime(5000)
    expect(runs.background).toHaveLength(0)
    expect(runs.syncRuns).toBe(1)
  })

  it("opened again before the killed run calls back: one background run, not two", () => {
    signals.createMemorySampler(darwin).close()
    const again = signals.createMemorySampler(darwin)
    hearKilled()
    expect(runs.background.map((run) => run.file)).toEqual(["/usr/bin/vm_stat"])
    finish()
    finish()
    vi.advanceTimersByTime(1000)
    expect(started("vm_stat")).toBe(1)
    // likewise while sysctl runs
    finish()
    again.close()
    const third = signals.createMemorySampler(darwin)
    hearKilled()
    vi.advanceTimersByTime(1000)
    expect(runs.background.map((run) => run.file)).toEqual(["/usr/bin/vm_stat"])
    third.close()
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
    hearKilled()
    vi.advanceTimersByTime(5000)
    expect(runs.background).toHaveLength(0)
  })

  it("single samples run vm_stat, and neither start nor stop the background run", () => {
    expect(signals.sampleMemoryOnce(darwin)).toMatchObject({ source: "darwin", ageMs: 0 })
    vi.advanceTimersByTime(5000)
    expect(runs.background).toHaveLength(0)
    const sampler = signals.createMemorySampler(darwin)
    finish()
    finish()
    vi.advanceTimersByTime(250)
    expect(signals.sampleMemoryOnce(darwin)).toMatchObject({ pressureLevel: "warn", ageMs: 0 })
    expect(runs.syncRuns).toBe(2)
    expect(runs.killed).toBe(0)
    vi.advanceTimersByTime(750)
    expect(started("vm_stat")).toBe(1)
    sampler.close()
    expect(runs.killed).toBe(1)
    // (the pressure level is the background's: none without it)
    expect(signals.sampleMemoryOnce(darwin).pressureLevel).toBeUndefined()
  })

  it("the samplers have a single sample's reading, and no older one that arrives after it", () => {
    const sampler = signals.createMemorySampler(darwin)
    finish()
    finish()
    sampler.sample()
    // the event loop is kept from the background run's result: a sampler's samples get older
    vi.advanceTimersByTime(3000)
    expect(sampler.sample().ageMs).toBe(3000)
    expect(runs.syncRuns).toBe(0)
    signals.sampleMemoryOnce(darwin)
    expect(sampler.sample().ageMs).toBe(0)
    // the background result arrives: it began before the synchronous one, which stays
    vi.advanceTimersByTime(5)
    finish()
    expect(sampler.sample().ageMs).toBe(5)
    sampler.close()
  })

  it("between two readings the process's own growth is subtracted", () => {
    let rss = 1000 * 1024 * 1024
    vi.spyOn(process.memoryUsage, "rss").mockImplementation(() => rss)
    const sampler = signals.createMemorySampler(darwin)
    const read = sampler.sample()
    rss += 300 * 1024 * 1024
    expect(sampler.sample()).toMatchObject({ availMb: read.availMb - 300, ownMb: 1300 })
    sampler.close()
  })

  it("a sampler's first sample runs vm_stat when nothing was read since it opened", () => {
    const first = signals.createMemorySampler(darwin)
    finish()
    finish()
    // (the background answered since: no run of its own)
    expect(first.sample().ageMs).toBe(0)
    expect(runs.syncRuns).toBe(0)
    vi.advanceTimersByTime(500)
    // another one opens: what the first one's background read is from before
    const second = signals.createMemorySampler(darwin)
    expect(second.sample().ageMs).toBe(0)
    expect(runs.syncRuns).toBe(1)
    // (its next ones: any reading since, like every sampler's)
    vi.advanceTimersByTime(3000)
    expect(second.sample().ageMs).toBe(3000)
    expect(first.sample().ageMs).toBe(3000)
    expect(runs.syncRuns).toBe(1)
    first.close()
    second.close()
  })

  it("the background run a sampler starts is a reading since it opened", () => {
    // (a clock that goes on with every look at it, as a real one does)
    let now = 0
    vi.spyOn(performance, "now").mockImplementation(() => now++)
    const sampler = signals.createMemorySampler(darwin)
    finish()
    finish()
    expect(sampler.sample().source).toBe("darwin")
    expect(runs.syncRuns).toBe(0)
    sampler.close()
  })

  it("a vm_stat that fails: os.freemem(), one synchronous run per sampler, the loop goes on", () => {
    runs.sync = "throws"
    const sampler = signals.createMemorySampler(darwin)
    for (const run of runs.background.splice(0)) run.done(new Error("failed"), "")
    expect(started("sysctl")).toBe(1)
    finish()
    expect(sampler.sample()).toMatchObject({ source: "os", ageMs: 0 })
    expect(sampler.sample().source).toBe("os")
    expect(runs.syncRuns).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(started("vm_stat")).toBe(1)
    // it works again: the reading of the background – which is not a single sample's
    finish()
    expect(sampler.sample().source).toBe("darwin")
    expect(signals.sampleMemoryOnce(darwin).source).toBe("os")
    expect(runs.syncRuns).toBe(2)
    sampler.close()
  })

  it("a sampler has nothing of what was read before it opened", () => {
    const earlier = signals.createMemorySampler(darwin)
    finish()
    finish()
    expect(earlier.sample().source).toBe("darwin")
    earlier.close()
    expect(signals.sampleMemoryOnce(darwin).source).toBe("darwin")
    vi.advanceTimersByTime(60_000)
    // vm_stat no longer answers what can be read
    runs.sync = "garbage"
    const later = signals.createMemorySampler(darwin)
    expect(later.sample()).toMatchObject({ source: "os", ageMs: 0 })
    expect(later.sample().source).toBe("os")
    expect(signals.sampleMemoryOnce(darwin).source).toBe("os")
    later.close()
  })
})
