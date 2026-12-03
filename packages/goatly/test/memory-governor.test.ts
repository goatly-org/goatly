import { describe, expect, it } from "vitest"
import {
  createMemoryGovernor,
  mainRoomMb,
  memoryReserveMb,
  MIN_BUDGET,
  type Decision,
  type GovernorInput,
  type GovernorSample,
  type WorkerView,
} from "../src/node/build/memory-governor"

const worker = (id: number, more: Partial<WorkerView> = {}): WorkerView => ({
  id,
  starting: false,
  retiring: false,
  heapMb: 300,
  liveMb: 200,
  bufferedMb: 0,
  budgetMb: 1024,
  capMb: 3600,
  finalAttempt: false,
  ...more,
})

const input = (
  t: number,
  availMb: number,
  workers: WorkerView[],
  more: Partial<GovernorInput> = {},
) =>
  ({
    t,
    sample: { availMb, ownMb: 2000, limitMb: 30000, ageMs: 0 },
    bundlesReady: true,
    pending: 40000,
    queriedPerSec: 1000,
    workers,
    ...more,
  }) satisfies GovernorInput

describe("memory governor rules", () => {
  it("starts as many workers as fit next to the reserve and the main thread's room", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    // (8700 − 2 × 900 reserve − 512 main) / 640 = 10 → the most, 5
    expect(g.initialCount({ availMb: 8700, ownMb: 600, limitMb: 30000, ageMs: 0 })).toBe(5)
    expect(g.initialCount({ availMb: 3600, ownMb: 600, limitMb: 30000, ageMs: 0 })).toBe(2)
    expect(g.initialCount({ availMb: 1200, ownMb: 600, limitMb: 30000, ageMs: 0 })).toBe(0)
    const fixed = createMemoryGovernor({
      runtime: "node",
      maxWorkers: 5,
      needMb: 512,
      reserveMb: 4000,
    })
    // (a reserve the user set: (5000 − 2 × 4000 − 512) / 640 < 0)
    expect(fixed.initialCount({ availMb: 5000, ownMb: 600, limitMb: 30000, ageMs: 0 })).toBe(0)
  })

  it("cuts budgets at once and raises them slowly while memory is free", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [worker(0, { budgetMb: 4000 }), worker(1, { budgetMb: 4000 })]
    // pool: 5000 + 600 − 2 × 900 − 256 = 3544 → 1772 each → 1728 (multiples of 64)
    const d = g.step(input(0, 5000, ws))
    expect(d.zone).toBe("green")
    expect(d.budgets.get(0)).toBe(1728)
    // (up from 1024 by at most 5% per tick)
    const up = g.step(input(250, 5000, [worker(0, { budgetMb: 1024 }), worker(1)]))
    expect(up.budgets.get(0)).toBe(1088)
    for (const [, b] of up.budgets) expect(b % 64).toBe(0)
  })

  it("keeps budgets within a worker's cap, also below the least budget (a limit the user set)", () => {
    const g = createMemoryGovernor({ runtime: "bun", maxWorkers: 2, needMb: 512 })
    const ws = [
      worker(0, { capMb: 16, budgetMb: 16, heapMb: 40 }),
      worker(1, { capMb: 16, budgetMb: 16 }),
    ]
    for (const availMb of [9000, 1500, 600])
      for (const [, b] of g.step(
        input(availMb === 9000 ? 0 : availMb === 1500 ? 250 : 500, availMb, ws),
      ).budgets)
        expect(b).toBe(16)
    expect(g.initialBudget({ availMb: 9000, ownMb: 500, limitMb: 16000, ageMs: 0 }, 2, 16)).toBe(16)
  })

  it("squeezes workers to their heaps when memory gets low and pings idle ones", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // (free 1500 MB < 2 × reserve 900: yellow)
    const d = g.step(
      input(0, 1500, [worker(0, { heapMb: 700 }), worker(1, { heapMb: 300, unit: "query" })]),
    )
    expect(d.zone).toBe("yellow")
    expect(d.budgets.get(0)).toBeLessThanOrEqual(704)
    expect(d.budgets.get(1)).toBeLessThanOrEqual(320)
    expect(d.budgets.get(1)).toBeGreaterThanOrEqual(MIN_BUDGET)
    // (only the idle one is pinged; the other applies it after its batch)
    expect(d.ping).toEqual([0])
    expect(d.shed).toBeUndefined()
  })

  it("stops the largest worker when memory runs out, never the last one unless it's dire", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [
      worker(0, { heapMb: 900 }),
      worker(1, { heapMb: 2000, unit: "finish" }),
      worker(2, { heapMb: 1500, unit: "query" }),
      worker(3, { heapMb: 3000, unit: "query", finalAttempt: true }),
    ]
    const d = g.step(input(0, 600, ws))
    expect(d.zone).toBe("red")
    // (not the one saving its caches, not a page on its last try; its heap didn't grow since its
    // batch was sent: no try of its pages)
    expect(d.shed).toEqual({ id: 2, own: false })
    // at most one per tick
    expect(
      g.step(
        input(
          100,
          600,
          ws.filter((w) => w.id !== 2),
        ),
      ).shed,
    ).toBeUndefined()
    const one = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    expect(one.step(input(0, 600, [worker(0, { heapMb: 900 })])).shed).toBeUndefined()
    expect(one.step(input(250, 300, [worker(0, { heapMb: 900 })])).shed?.id).toBe(0)
  })

  it("retires workers after a second of too little memory for them", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    const ws = [0, 1, 2, 3].map((id) => worker(id, { heapMb: 250, bufferedMb: id === 1 ? 50 : 0 }))
    // yellow (1600 < 1800) with a pool of 1600 + 1000 − 900 − 256 = 1444: 2 workers fit
    expect(g.step(input(0, 1600, ws)).retire).toEqual([])
    expect(g.step(input(500, 1600, ws)).retire).toEqual([])
    const d = g.step(input(1000, 1600, ws))
    // (those without buffered pages first)
    expect(d.retire).toHaveLength(2)
    expect(d.retire).not.toContain(1)
  })

  it("starts one more worker when memory stayed free for a moment and work is left", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [worker(0)]
    let spawned: number | undefined
    for (let t = 0; t <= 30_000; t += 250) {
      const d = g.step(input(t, 9000, ws))
      if (d.spawn) {
        spawned = t
        break
      }
    }
    // (after 2 s of green)
    expect(spawned).toBe(2000)
    // a starting worker, little work left, or low memory: none
    const h = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const decide = (more: Partial<GovernorInput>, workers = ws) => {
      let any = false
      for (let t = 0; t <= 10_000; t += 250) any ||= h.step(input(t, 9000, workers, more)).spawn > 0
      return any
    }
    expect(decide({}, [worker(0), worker(1, { starting: true })])).toBe(false)
    const k = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    let few = false
    for (let t = 0; t <= 10_000; t += 250)
      few ||= k.step(input(t, 9000, ws, { pending: 50 })).spawn > 0
    expect(few).toBe(false)
  })

  it("doesn't start one under memory pressure (PSI, macOS's level)", () => {
    const spawnsWith = (sample: Partial<GovernorSample>) => {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
      let psi = 0
      for (let t = 0; t <= 10_000; t += 250) {
        psi += (sample.psiSomeUs ?? 0) * 250
        const at = input(t, 9000, [worker(0)])
        const more = { ...sample, ...(sample.psiSomeUs !== undefined ? { psiSomeUs: psi } : {}) }
        if (g.step({ ...at, sample: { ...at.sample, ...more } }).spawn) return true
      }
      return false
    }
    expect(spawnsWith({ pressureLevel: "normal" })).toBe(true)
    expect(spawnsWith({ pressureLevel: "warn" })).toBe(false)
    // (stalled 10% of the time: µs per ms)
    expect(spawnsWith({ psiSomeUs: 100 })).toBe(false)
    expect(spawnsWith({ psiSomeUs: 1 })).toBe(true)
  })

  it("only lets a worker that ran out of memory be replaced when memory allows", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    expect(g.admitRespawn(input(0, 6000, [worker(0)]))).toBe(true)
    expect(g.admitRespawn(input(0, 1000, [worker(0)]))).toBe(false)
    // (the last one: when its need fits next to the reserve)
    expect(g.admitRespawn(input(0, 1600, []))).toBe(true)
  })

  it("counts the 128 MB a worker takes beside its heap when one is replaced", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // next to one that runs: the pool – 2908 + 300 − 2 × 900 − 256 = 1152 MB – less those 128 MB
    // leaves the two 512 MB each (without them a pool of 1024 MB would do: 2780 MB free)
    expect(g.admitRespawn(input(0, 2908, [worker(0)]))).toBe(true)
    expect(g.admitRespawn(input(0, 2800, [worker(0)]))).toBe(false)
    // the last one: 512 + 128 MB next to the reserve of 900 MB
    expect(g.admitRespawn(input(0, 1540, []))).toBe(true)
    expect(g.admitRespawn(input(0, 1512, []))).toBe(false)
  })
})

describe("memory governor: taking more, and giving it back", () => {
  /**
   * one worker whose heap fills 90% of its budget on a machine with 4000 MB free without it
   * (reserve 900 MB): free memory falls by 1.2 × its heap
   */
  function oneWorker() {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 1, needMb: 512 })
    const w = worker(0, { budgetMb: 1024, heapMb: 900 })
    let t = 0
    let psi = 0
    const tick = (more: { availMb?: number; psiShare?: number } = {}) => {
      psi += (more.psiShare ?? 0) * 250_000
      const availMb = more.availMb ?? 4000 - 1.2 * w.heapMb
      const at = input(t, availMb, [w])
      const ownMb = 1000 + 1.2 * w.heapMb
      const d = g.step({ ...at, sample: { ...at.sample, ownMb, psiSomeUs: psi } })
      w.budgetMb = d.budgets.get(0)!
      w.heapMb = 0.9 * w.budgetMb
      t += 250
      return g.state!
    }
    return {
      tick,
      seconds: (n: number, more?: Parameters<typeof tick>[0]) => {
        for (let i = 0; i < 4 * n; i++) tick(more)
        return g.state!
      },
    }
  }

  it("leaves less memory free, step by step, while the build could use it and nothing pushes back", () => {
    const { tick, seconds } = oneWorker()
    // (2 × the reserve at first, then 64 MB less every second, down to 1.25 × the reserve)
    expect(tick().freeTargetMb).toBe(1800)
    expect(seconds(4).freeTargetMb).toBe(1800 - 4 * 64)
    const s = seconds(10)
    expect(s.freeTargetMb).toBe(1125)
    expect(s.zone).toBe("green")
    // (the budget grew into what was taken)
    expect(s.poolMb).toBeGreaterThan(4000 - 1.2 * 1600 + 1600 - 1800 - 256)
  })

  it("gives it back when the system slows down, and waits before taking it again", () => {
    const { seconds } = oneWorker()
    expect(seconds(14).freeTargetMb).toBe(1125)
    // stalled for memory 10% of the time (noticed within 5 s of it): half of what was taken every
    // second, then 64 MB more left free every second, up to 3 × the reserve
    const back = seconds(10, { psiShare: 0.1 })
    expect(back.pressure).toBe(true)
    expect(back.freeTargetMb).toBeGreaterThan(1800)
    expect(seconds(30, { psiShare: 0.1 }).freeTargetMb).toBe(2700)
    // calm again (once the 10 s of PSI passed): nothing changes for 20 s, then a step a second –
    // back to 2 × the reserve, and beyond it half as far as before (320 MB) plus a step for 30 s
    // without trouble
    expect(seconds(22).freeTargetMb).toBe(2700)
    expect(seconds(30).freeTargetMb).toBe(1800 - 320 - 64)
  })

  it("gives all of it back at once when memory runs low", () => {
    const { tick, seconds } = oneWorker()
    expect(seconds(14).freeTargetMb).toBe(1125)
    expect(tick({ availMb: 800 }).zone).toBe("red")
    expect(tick().freeTargetMb).toBe(1800)
  })

  it("retires one worker at a time while the system slows down for memory", () => {
    for (const sample of [{ psi: 0.4 }, { pressureLevel: "critical" as const }]) {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
      let ws = [0, 1, 2, 3].map((id) => worker(id))
      const stops = new Map<number, number>()
      const retired: number[] = []
      let psi = 0
      for (let t = 0; t <= 20_000; t += 250) {
        psi += (sample.psi ?? 0) * 250_000
        // (a retiring worker renders what it holds and stops a second later)
        ws = ws.filter((w) => !(stops.get(w.id)! <= t))
        const at = input(t, 9000, ws)
        const level = "pressureLevel" in sample ? { pressureLevel: sample.pressureLevel } : {}
        const d = g.step({ ...at, sample: { ...at.sample, psiSomeUs: psi, ...level } })
        expect(d.spawn).toBe(0)
        for (const id of d.retire) {
          ws.find((w) => w.id === id)!.retiring = true
          stops.set(id, t + 1000)
          retired.push(t)
        }
      }
      // (after a second of it, then every 5 s – never the last one)
      expect(retired).toEqual("psi" in sample ? [1250, 6250, 11_250] : [1000, 6000, 11_000])
      expect(ws.filter((w) => !w.retiring)).toHaveLength(1)
    }
  })
})

describe("memory governor: what a stop costs, and whom", () => {
  it("doesn't count a stop as a try of the pages when the governor cut the budget itself", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // (heaps unchanged since their batches were sent, budgets cut to 256 since)
    const ws = [0, 1].map((id) =>
      worker(id, {
        heapMb: 700,
        budgetMb: 256,
        unit: "query",
        unitHeapMb: 700,
        unitBudgetMb: 1536,
      }),
    )
    const d = g.step(input(0, 600, ws))
    expect(d.shed?.own).toBe(false)
    // a heap that grew far beyond the budget it had: its pages had a try
    const h = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const grown = [
      worker(0, {
        heapMb: 2600,
        budgetMb: 512,
        unit: "query",
        unitHeapMb: 400,
        unitBudgetMb: 1024,
      }),
      worker(1, { heapMb: 300 }),
    ]
    expect(h.step(input(0, 600, grown)).shed).toEqual({ id: 0, own: true })
  })

  it("never stops the last worker that still builds pages, nor a finished one", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [
      worker(0, { heapMb: 400, unit: "query" }),
      worker(1, { heapMb: 900, retiring: true, unit: "finish" }),
      worker(2, { heapMb: 1200, finished: true }),
    ]
    // red, not dire (600 MB free, reserve 900)
    const d = g.step(input(0, 600, ws))
    expect(d.zone).toBe("red")
    expect(d.shed).toBeUndefined()
    // nearly nothing left: then it is
    expect(g.step(input(250, 300, ws)).shed?.id).toBe(0)
  })

  it("counts retiring workers' heaps as memory that comes back (no retiring down to one)", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    const ws = [0, 1, 2, 3].map((id) => worker(id, { heapMb: 400, bufferedMb: 20 }))
    let retired: number[] = []
    for (let t = 0; t <= 10_000; t += 250) {
      // yellow: room for 2 (1760 + 1600 − 2 × 900 − 512 = 1048 MB); retirees hold their heaps,
      // they render their buffers first
      const d = g.step(input(t, 1760, ws, { bundlesReady: false }))
      for (const id of d.retire) ws.find((w) => w.id === id)!.retiring = true
      retired = retired.concat(d.retire)
    }
    expect(retired).toHaveLength(2)
  })

  it("keeps the reserve the user set, also when it is more than a quarter of the memory", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512, reserveMb: 4000 })
    const at = (availMb: number) => ({
      ...input(0, availMb, [worker(0)]),
      sample: { availMb, ownMb: 2000, limitMb: 8192, ageMs: 0 },
    })
    expect(g.step(at(5000)).zone).toBe("yellow")
    expect(g.state?.reserveMb).toBe(4000)
  })
})

// ---- a model of a machine shared with other processes ---------------------------------------------

interface PlantWorker {
  id: number
  heap: number
  startsAt: number
  stopsAt?: number
  budget: number
  retiring: boolean
}

/**
 * Simulates a build on a machine of `limit` MB whose other processes use `others(t)` MB: workers
 * start in 1.5 s with 150 MB, their heaps grow towards their budgets while they work and drop their
 * caches (back to 250 MB) at 85% of it, every 0.5 s; the build's memory is the main thread's plus
 * 1.2 × the workers' heaps. `reclaimable`: memory of the others the OS frees (1 GB/s) once less
 * than `reclaimBelow` MB is free (it compresses or swaps out idle pages: 2% stalled); `thrash`:
 * below it with nothing left to free, 40% of the time stalled; `psi(t)`: stalls of the others'
 * making. Returns what happened.
 */
function simulate(options: {
  limit: number
  others: (t: number) => number
  seconds: number
  maxWorkers?: number
  runtime?: "node" | "bun"
  /** the need is measured from this second on (as once a worker ran a page of every query) */
  sampledFrom?: number
  pages?: number
  reclaimable?: number
  reclaimBelow?: number
  thrash?: boolean
  psi?: (t: number) => number
}) {
  const runtime = options.runtime ?? "node"
  const f = runtime === "bun" ? 1.7 : 1.2
  const g = createMemoryGovernor({
    runtime,
    maxWorkers: options.maxWorkers ?? 5,
    needMb: 512,
  })
  const main = 700
  const own = (ws: PlantWorker[]) => main + ws.reduce((n, w) => n + f * w.heap, 0) + 100
  let reclaimed = 0
  let psi = 0
  const avail = (t: number, ws: PlantWorker[]) =>
    options.limit - (options.others(t) - reclaimed) - own(ws)
  let pending = options.pages ?? 1e9
  const startT = 0
  let ws: PlantWorker[] = []
  let nextId = 0
  const sample = (t: number) => ({
    availMb: Math.max(0, avail(t, ws)),
    ownMb: own(ws),
    limitMb: options.limit,
    ageMs: 0,
    psiSomeUs: psi,
  })
  const n0 = g.initialCount(sample(startT))
  // (at least one, as the pool starts)
  for (let i = 0; i < Math.max(1, n0); i++)
    ws.push({
      id: nextId++,
      heap: 150,
      startsAt: 0,
      budget: g.initialBudget(sample(0), Math.max(1, n0), 3600),
      retiring: false,
    })
  const counts: number[] = []
  let minAvail = Infinity
  let oom = 0
  let sheds = 0
  let retires = 0
  let spawns = 0
  let events = 0
  const decisions: Decision[] = []
  let stalled = 0
  for (let ms = 0; ms <= options.seconds * 1000; ms += 250) {
    const t = ms / 1000
    // the OS frees memory of the others when little is free – or the system thrashes
    let share = options.psi?.(t) ?? 0
    if (avail(t, ws) < (options.reclaimBelow ?? -Infinity)) {
      if (reclaimed < (options.reclaimable ?? 0)) {
        reclaimed = Math.min(options.reclaimable!, reclaimed + 250)
        share = Math.max(share, 0.02)
      } else if (options.thrash) share = Math.max(share, 0.4)
    }
    psi += share * 250_000
    if (share >= 0.2) stalled++
    // workers work, drop their caches at 85% of their budget (batch ends every 0.5 s)
    for (const w of ws) {
      if (t < w.startsAt + 1.5) continue
      if (w.retiring) {
        w.stopsAt ??= t + 0.5
        continue
      }
      w.heap = Math.min(w.heap + 0.25 * 400, 0.95 * w.budget + 50)
      if (ms % 500 === 0 && w.heap >= 0.85 * w.budget) w.heap = Math.min(250, w.heap)
      pending = Math.max(0, pending - 0.25 * 300)
    }
    ws = ws.filter((w) => w.stopsAt === undefined || t < w.stopsAt)
    const a = avail(t, ws)
    minAvail = Math.min(minAvail, a)
    if (a < 0) oom++
    const views: WorkerView[] = ws.map((w) => ({
      id: w.id,
      starting: t < w.startsAt + 1.5,
      retiring: w.retiring,
      heapMb: t < w.startsAt + 1.5 ? 0 : w.heap,
      liveMb: Math.min(w.heap, 250),
      bufferedMb: 0,
      budgetMb: w.budget,
      capMb: 3600,
      finalAttempt: false,
    }))
    const d = g.step({
      t: ms,
      sample: sample(t),
      bundlesReady: t > 10,
      pending,
      queriedPerSec: 300 * ws.length,
      sampled: options.sampledFrom !== undefined && t >= options.sampledFrom,
      workers: views,
    })
    decisions.push(d)
    for (const w of ws) w.budget = d.budgets.get(w.id) ?? w.budget
    if (d.shed) {
      ws = ws.filter((w) => w.id !== d.shed!.id)
      sheds++
      events++
    }
    for (const id of d.retire) {
      const w = ws.find((x) => x.id === id)
      if (w) w.retiring = true
      retires++
      events++
    }
    for (let k = 0; k < d.spawn; k++) {
      ws.push({
        id: nextId++,
        heap: 150,
        startsAt: t,
        budget: g.initialBudget(sample(t), ws.length + 1, 3600, true),
        retiring: false,
      })
      spawns++
      events++
    }
    counts.push(ws.filter((w) => !w.retiring).length)
  }
  return {
    counts,
    minAvail,
    oom,
    sheds,
    retires,
    spawns,
    events,
    n0,
    decisions,
    reclaimed,
    stalled,
  }
}

/** a seeded random walk (±step MB per second) */
function randomWalk(seed: number, step: number) {
  let x = seed
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1
  const values: number[] = []
  let v = 0
  for (let i = 0; i < 4000; i++)
    values.push((v = Math.max(-step, Math.min(step, v + rnd() * step * 0.3))))
  return (t: number) => values[Math.floor(t * 4)] ?? 0
}

describe("memory governor on a model of a shared 30 GB machine", () => {
  for (const runtime of ["node", "bun"] as const)
    it(`keeps its workers on a quiet machine, and its heaps don't squeeze themselves (${runtime})`, () => {
      const r = simulate({ limit: 30000, others: () => 20000, seconds: 300, runtime })
      expect(r.n0).toBe(5)
      expect(r.oom).toBe(0)
      expect(r.sheds + r.retires).toBe(0)
      expect(r.counts.at(-1)).toBe(5)
      // (the heaps fill their budgets: free memory stays above the yellow line)
      expect(r.decisions.filter((d) => d.zone !== "green")).toHaveLength(0)
    })

  for (const runtime of ["node", "bun"] as const) {
    it(`survives other processes taking 5 GB at 2 GB/s (${runtime})`, () => {
      const others = (t: number) => 20000 + Math.max(0, Math.min(5000, (t - 30) * 2000))
      const r = simulate({ limit: 30000, others, seconds: 120, runtime })
      expect(r.oom).toBe(0)
      expect(r.minAvail).toBeGreaterThan(0)
      expect(r.counts.at(-1)).toBeLessThan(5)
      expect(r.counts.at(-1)).toBeGreaterThanOrEqual(1)
    })

    it(`survives a sudden 3 GB step (${runtime})`, () => {
      const others = (t: number) => (t >= 30 ? 23000 : 20000)
      const r = simulate({ limit: 30000, others, seconds: 90, runtime })
      // (a step within one tick can't be anticipated: memory stays positive)
      expect(r.oom).toBe(0)
    })
  }

  it("adds workers when other processes free memory", () => {
    const others = (t: number) => (t < 20 ? 26500 : 16500)
    const r = simulate({ limit: 30000, others, seconds: 120 })
    expect(r.n0).toBeLessThan(5)
    const reached = r.counts.findIndex((n) => n === 5)
    expect(reached).toBeGreaterThan(0)
    // (within a minute of the memory freeing up)
    expect(reached / 4).toBeLessThan(80)
    expect(r.oom).toBe(0)
  })

  it("doesn't follow noise", () => {
    const walk = randomWalk(42, 400)
    const r = simulate({ limit: 30000, others: (t) => 20000 + walk(t), seconds: 300 })
    expect(r.oom).toBe(0)
    expect(r.sheds + r.retires + r.spawns).toBe(0)
  })

  it("backs off from memory that comes and goes", () => {
    // others ±3 GB every 30 s for 10 minutes
    const others = (t: number) => (Math.floor(t / 15) % 2 ? 23500 : 20500)
    const r = simulate({ limit: 30000, others, seconds: 600 })
    expect(r.oom).toBe(0)
    // (without the cooldown it would follow every change: 40)
    expect(r.spawns).toBeLessThanOrEqual(8)
  })

  it("takes the memory the OS frees only once the build asks for it", () => {
    // (2.7 GB free of 16 GB: room for one worker; the OS frees up to 4 GB of the others' once
    // less than 1.3 GB is free – what is left free without asking is 2 × the reserve, 1 GB, plus
    // the main thread's room)
    const r = simulate({
      limit: 16384,
      others: () => 12850,
      reclaimable: 4000,
      reclaimBelow: 1300,
      seconds: 120,
    })
    expect(r.n0).toBe(1)
    expect(r.reclaimed).toBeGreaterThan(0)
    expect(r.counts[40 * 4]).toBeGreaterThanOrEqual(3)
    expect(r.counts.at(-1)).toBeGreaterThanOrEqual(3)
    expect(r.oom).toBe(0)
    expect(r.sheds + r.retires).toBe(0)
  })

  it("backs off when taking more makes the system slow down", () => {
    // (nothing to free: below 1.3 GB free the system thrashes)
    const r = simulate({
      limit: 16384,
      others: () => 13000,
      reclaimBelow: 1300,
      thrash: true,
      seconds: 300,
    })
    expect(r.oom).toBe(0)
    expect(r.sheds).toBe(0)
    expect(Math.max(...r.counts)).toBeLessThanOrEqual(2)
    // (it doesn't keep trying: a few seconds of it, not minutes)
    expect(r.stalled / 4).toBeLessThan(30)
  })

  it("doesn't keep trying workers the system slows down for, also when a worker needs little", () => {
    // (as above, with the need measured: 313 MB instead of the 512 MB estimated – more workers
    // fit by the free memory, and the system thrashes with them)
    const at = (seconds: number) =>
      simulate({
        limit: 16384,
        others: () => 13000,
        reclaimBelow: 1300,
        thrash: true,
        sampledFrom: 3,
        seconds,
      })
    const r = at(900)
    expect(r.oom).toBe(0)
    expect(r.sheds).toBe(0)
    // (3 workers run without trouble, the fourth makes the system thrash: it is tried again
    // after 2, 4, 8 minutes – not every minute or two, which were 12 starts in 15 minutes)
    expect(r.spawns).toBeLessThanOrEqual(9)
    expect(at(3600).spawns - r.spawns).toBeLessThanOrEqual(3)
    expect(r.stalled / 4).toBeLessThan(35)
    // …and meanwhile the build runs the 3 that ran before the start, not the 2 a stop leaves:
    // each stop takes two of the four workers (half of them at a time), a third is back after
    // the cooldown, 40 s later – the fourth only once those 2, 4, 8 minutes passed without a stop
    const seconds = (n: number) => r.counts.filter((c) => c >= n).length / 4
    expect(seconds(3)).toBeGreaterThan(0.8 * 900)
    expect(seconds(4)).toBeLessThan(60)
  })

  it("follows memory that comes and goes, noise and a quiet machine the same with a measured need", () => {
    const quiet = simulate({ limit: 30000, others: () => 20000, seconds: 300, sampledFrom: 3 })
    expect(quiet.sheds + quiet.retires).toBe(0)
    expect(quiet.counts.at(-1)).toBe(5)
    const walk = randomWalk(42, 400)
    const noise = simulate({
      limit: 30000,
      others: (t) => 20000 + walk(t),
      seconds: 300,
      sampledFrom: 3,
    })
    expect(noise.oom).toBe(0)
    expect(noise.sheds + noise.retires + noise.spawns).toBe(0)
    const others = (t: number) => (Math.floor(t / 15) % 2 ? 23500 : 20500)
    const waves = simulate({ limit: 30000, others, seconds: 600, sampledFrom: 3 })
    expect(waves.oom).toBe(0)
    expect(waves.spawns).toBeLessThanOrEqual(8)
  })

  it("gives way to a system that slows down for memory, and comes back after", () => {
    // others thrash from 60 s to 90 s
    const r = simulate({
      limit: 30000,
      others: () => 20000,
      psi: (t) => (t >= 60 && t < 90 ? 0.4 : 0),
      seconds: 240,
    })
    expect(r.counts[59 * 4]).toBe(5)
    expect(r.counts[89 * 4]).toBe(1)
    expect(r.counts.at(-1)).toBe(5)
    expect(r.oom + r.sheds).toBe(0)
    // the same when the fifth worker had started half a minute before the stall (4 fit at the
    // start): the stall stops four workers, but it is one start that was followed by a stop –
    // not four, each of which would lower the ceiling to the workers left and double the wait
    for (const sampledFrom of [undefined, 3]) {
      const late = simulate({
        limit: 30000,
        others: () => 24000,
        psi: (t) => (t >= 30 && t < 60 ? 0.4 : 0),
        seconds: 600,
        sampledFrom,
      })
      expect(late.n0).toBe(4)
      expect(late.counts[29 * 4]).toBe(5)
      expect(late.counts[59 * 4]).toBe(1)
      expect(late.counts[300 * 4]).toBe(5)
      expect(late.counts.at(-1)).toBe(5)
      expect(late.oom + late.sheds).toBe(0)
    }
  })

  it("is back at all its workers minutes after a stall of the others' making stopped a worker that had just started again", () => {
    // three stalls of 20 s, 100 s apart, on the quiet machine. The second comes 50 s after the
    // workers the first one stopped were all back, the third 3 s after the first of them started
    // once more: two starts that a stop followed – the second one from 1 worker to 2
    const stalls = [60, 160, 260]
    const r = simulate({
      limit: 30000,
      others: () => 20000,
      psi: (t) => (stalls.some((s) => t >= s && t < s + 20) ? 0.4 : 0),
      seconds: 600,
    })
    expect(r.oom + r.sheds).toBe(0)
    expect(r.counts[279 * 4]).toBe(1)
    /** when the build runs `n` workers again after the last stall (s) */
    const again = (n: number) => r.counts.findIndex((c, i) => i >= 280 * 4 && c >= n) / 4
    // the build keeps to that 1 worker for 4 minutes after the last stop, at 262 s (twice 2
    // minutes: the second such start), then all of them come back. Measured: 5 workers at
    // 515.5 s – with one worker more per wait it was 1222 s, 16 minutes after the last stall
    // (before a start that a stop followed held the build back at all: 395.75 s)
    expect(r.counts.at(-1)).toBe(5)
    expect(again(2)).toBeGreaterThanOrEqual(262 + 240)
    expect(again(5)).toBeLessThan(530)
    // (one at a time, as after any stop: a worker starts in 1.5 s, the next one 3 s after it
    // is ready – three more in 13.5 s)
    expect(Math.max(...r.decisions.map((d) => d.spawn))).toBe(1)
    expect(again(5) - again(2)).toBeLessThan(15)
  })

  it("gives way down to one worker when others take almost everything", () => {
    const others = (t: number) => 20000 + Math.max(0, Math.min(7500, (t - 30) * 500))
    const r = simulate({ limit: 30000, others, seconds: 120 })
    expect(r.oom).toBe(0)
    expect(r.counts.at(-1)).toBe(1)
  })
})

describe("memory governor: what a worker needs", () => {
  it("raises the prior by the workers' reports, never lowers it", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    const run = (t0: number, seconds: number, liveMb: number) => {
      for (let t = t0; t < t0 + 1000 * seconds; t += 250) {
        const ws = [0, 1].map((id) => worker(id, { heapMb: liveMb, liveMb, budgetMb: 2048 }))
        g.step(input(t, 20000, ws, { bundlesReady: true }))
      }
      return g.state!.needMb
    }
    expect(run(0, 10, 60)).toBe(512)
    expect(run(10_000, 10, 600)).toBeGreaterThan(700)
  })

  it("needs 96 MB at least, however little the workers hold", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    // (measured: no engine, and 1.25 × a live heap of 20 MB – 25 MB)
    g.step(input(0, 9000, [worker(0, { heapMb: 20, liveMb: 20 })], { sampled: true }))
    expect(g.state?.measured).toBe(true)
    expect(g.state?.needMb).toBe(96)
  })
})

// ---- engines: memory no budget frees, set aside before a worker starts ----------------------------

describe("memory governor: what is left free on a small machine", () => {
  it("leaves an eighth of the memory below 4 GB, 512–1536 MB above", () => {
    expect([1000, 2000, 4096, 8192, 16384, 30000, 64000].map(memoryReserveMb)).toEqual([
      125, 250, 512, 512, 512, 900, 1536,
    ])
    // the main thread's room: while Vite bundles, and afterwards
    expect([1000, 2000, 4096, 16384].map((mb) => mainRoomMb(mb, false))).toEqual([
      128, 250, 512, 512,
    ])
    expect([1000, 2000, 4096, 16384].map((mb) => mainRoomMb(mb, true))).toEqual([64, 125, 256, 256])
  })

  it("starts as many workers as fit by the estimate of what one takes", () => {
    // (a small site: 173 MB for heap and engine, 301 MB in all)
    const g = createMemoryGovernor({
      runtime: "node",
      maxWorkers: 3,
      needMb: 173,
      engineMb: 74,
      workerMb: 301,
    })
    const count = (availMb: number, limitMb: number) =>
      g.initialCount({ availMb, ownMb: 255, limitMb, ageMs: 0 })
    // 2 GB: (1700 − 2 × 250 − 250) / 301
    expect(count(1700, 2000)).toBe(3)
    expect(count(1200, 1500)).toBe(2)
    expect(count(922, 1200)).toBe(1)
    expect(count(728, 1000)).toBe(1)
    expect(count(400, 1000)).toBe(0)
  })
})

describe("memory governor: engines", () => {
  /** a site whose workers' engines hold 640 MB – estimated at 1300 MB before one ran */
  const options = {
    runtime: "node",
    maxWorkers: 4,
    needMb: 1500,
    engineMb: 1300,
    workerMb: 1628,
  } as const
  const loaded = (id: number, more: Partial<WorkerView> = {}) =>
    worker(id, { heapMb: 100, liveMb: 100, engineMb: 640, answered: true, ...more })

  it("needs the estimate until a worker ran a page of every template, then what was measured", () => {
    const g = createMemoryGovernor(options)
    g.step(input(0, 4000, [loaded(0)]))
    expect(g.state?.needMb).toBe(1500)
    // the largest engine and 1.25 × the live heaps
    g.step(input(250, 4000, [loaded(0)], { sampled: true }))
    expect(g.state?.needMb).toBe(640 + 125)
    // (measured more than estimated: the estimate was too low)
    const low = createMemoryGovernor({ ...options, needMb: 300, engineMb: 200 })
    low.step(input(0, 4000, [loaded(0)]))
    expect(low.state?.needMb).toBe(765)
  })

  it("starts the workers the start left out at once, as many as fit by what was measured", () => {
    // by the estimate (1500 MB each) no second worker fits, however long memory stays free
    const e = createMemoryGovernor(options)
    let spawned = 0
    for (let t = 0; t <= 20_000; t += 250) spawned += e.step(input(t, 3000, [loaded(0)])).spawn
    expect(spawned).toBe(0)
    // measured: 765 MB each, and 128 MB for each that starts. Pool: 4000 + 740 − 2 × 900 − 256 =
    // 2684 – (2684 − 2 × 128) / 3 ≥ 765, a fourth would leave 575 MB each
    const g = createMemoryGovernor(options)
    const d = g.step(input(0, 4000, [loaded(0)], { sampled: true }))
    expect(d.spawn).toBe(2)
    expect(d.note).toBe("starting 2 workers")
    // (they start: their memory is spoken for, no more start meanwhile)
    const starting = [1, 2].map((id) => worker(id, { starting: true, heapMb: 0, liveMb: 0 }))
    const next = g.step(input(250, 4000, [loaded(0), ...starting], { sampled: true }))
    expect(next.spawn).toBe(0)
  })

  it("takes nothing for measured while the workers still start: they hold nothing yet", () => {
    const g = createMemoryGovernor(options)
    const starting = worker(0, { starting: true, heapMb: 0, liveMb: 0 })
    const d = g.step(input(0, 9000, [starting], { sampled: true }))
    expect(g.state?.needMb).toBe(1500)
    expect(g.state?.measured).toBe(false)
    expect(d.spawn).toBe(0)
    // (a later run starts by the estimate, too)
    expect(g.initialCount({ availMb: 9000, ownMb: 2000, limitMb: 30000, ageMs: 0 })).toBe(
      Math.floor((9000 - 1800 - 512) / 1628),
    )
  })

  it("stops a worker when the types the engines load right now won't fit, before the memory is gone", () => {
    // 2 GB free and a reserve of 900 MB: fine as long as the engines stay as they are
    const g = createMemoryGovernor(options)
    const ws = [0, 1, 2].map((id) =>
      worker(id, { heapMb: 100, liveMb: 100, engineMb: 200, answered: false, unit: "query" }),
    )
    expect(g.step(input(0, 2000, ws)).zone).toBe("green")
    // two of them load a type that will take 600 MB more each: 800 MB would be left
    const loading = ws.map((w, i) => (i ? { ...w, aheadMb: 600 } : w))
    const d = g.step(input(250, 2000, loading))
    expect(d.zone).toBe("red")
    // (one of those that load – stopping it saves the most –, and that is no try of its pages)
    expect([1, 2]).toContain(d.shed?.id)
    expect(d.shed?.own).toBe(false)
    // (the reason, for the warning: memory is still free – the loads will take 1200 MB of it)
    expect(d.shed?.loadingMb).toBe(1200)
    // with one load left 1400 MB stay free: no further stop
    const rest = loading.filter((w) => w.id !== d.shed!.id)
    const next = g.step(input(500, 2000, rest))
    expect(next.zone).toBe("green")
    expect(next.shed).toBeUndefined()
    // memory that is gone without any load: no such reason
    const g2 = createMemoryGovernor(options)
    g2.step(input(0, 2000, ws))
    const low = g2.step(input(250, 300, loading))
    expect(low.zone).toBe("red")
    expect(low.shed).toBeDefined()
    expect(low.shed?.loadingMb).toBeUndefined()
  })

  it("takes what an engine still loads off the heaps' budgets, too", () => {
    const g = createMemoryGovernor(options)
    // (its engine holds 200 MB and loads a type that takes 600 MB more: 800 MB are not its heap's.
    // Pool: 3000 + 300 − 2 × 900 − 256 = 1244 → 444 for the heap → 384)
    const d = g.step(
      input(0, 3000, [loaded(0, { engineMb: 200, aheadMb: 600 })], { sampled: true }),
    )
    expect(d.zone).toBe("green")
    expect(g.state?.enginesMb).toBe(800)
    expect(d.budgets.get(0)).toBe(384)
  })

  it("sets aside what the workers that still start take, when more are to follow", () => {
    const starting = [1, 2].map((id) => worker(id, { starting: true, heapMb: 0, liveMb: 0 }))
    const spawn = (availMb: number) =>
      createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 }).step(
        input(0, availMb, [worker(0), ...starting], { sampled: true }),
      ).spawn
    // measured: 250 MB each (1.25 × 200 MB). A fourth takes 128 MB as it starts, and so do the
    // two that start right now: (pool − 3 × 128) / 4 ≥ 250 from a pool of 1384 MB on – that is
    // 3140 + 300 − 2 × 900 − 256
    expect(spawn(3140)).toBe(1)
    // (by its own 128 MB alone a pool of 1128 MB would do; this one has 1200 MB)
    expect(spawn(2956)).toBe(0)
  })

  it("starts no more workers at once than leave the reserve free while they start", () => {
    // (a reserve of 250 MB; one worker with a heap of 2 GB, 100 MB of it live. By the pool –
    // what is free + 2000 − 2 × 250 − 256 – three more fit, at 125 MB each)
    const create = () =>
      createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512, reserveMb: 250 })
    const one = [worker(0, { heapMb: 2000, liveMb: 100 })]
    const start = (availMb: number) => create().step(input(0, availMb, one, { sampled: true }))
    // each takes 256 MB while it starts: 1018 MB free are 3 × 256 MB above the reserve
    expect(start(1018).spawn).toBe(3)
    // 550 MB free: one (294 MB stay free – two would leave 38 MB)
    const d = start(550)
    expect(d.zone).toBe("green")
    expect(d.spawn).toBe(1)
    // 1018 MB free while other processes take 200 MB a second: two – what a second of that
    // takes is gone as well (306 MB stay free)
    const g = create()
    for (let t = 0; t < 1000; t += 250) g.step(input(t, 1218 - t / 5, one))
    const falling = g.step(input(1000, 1018, one, { sampled: true }))
    expect(g.state?.fallRate).toBe(200)
    expect(falling.zone).toBe("green")
    expect(falling.spawn).toBe(2)
  })

  it("starts one at a time again, after a wait, once a worker had to stop for memory", () => {
    const g = createMemoryGovernor(options)
    const ws = [loaded(0, { unit: "query" }), loaded(1, { unit: "query" })]
    // red: one is stopped
    expect(g.step(input(0, 600, ws, { sampled: true })).shed).toBeDefined()
    let first: number | undefined
    for (let t = 250; t <= 120_000 && first === undefined; t += 250) {
      const d = g.step(input(t, 9000, [loaded(0)], { sampled: true }))
      if (d.spawn) {
        expect(d.spawn).toBe(1)
        first = t
      }
    }
    // (the cooldown after a stop: 60 s)
    expect(first).toBeGreaterThanOrEqual(60_000)
  })

  it("keeps the largest engine it saw as what a worker needs, also when that worker is gone", () => {
    const g = createMemoryGovernor(options)
    g.step(input(0, 4000, [loaded(0), loaded(1, { engineMb: 0 })], { sampled: true }))
    expect(g.state?.needMb).toBe(765)
    g.step(
      input(250, 4000, [loaded(1, { engineMb: 0, heapMb: 60, liveMb: 60 })], { sampled: true }),
    )
    // (640 MB of engine, 1.25 × its smoothed live heap of 90 MB)
    expect(g.state?.needMb).toBeCloseTo(640 + 1.25 * 90, 5)
    expect(g.state?.engineMb).toBe(640)
  })

  it("sizes heap budgets by the pool less the engines – loaded, or still to load", () => {
    const g = createMemoryGovernor(options)
    const ws = [loaded(0), loaded(1)]
    // pool: 3000 + 2 × 740 − 2 × 900 − 256 = 2424, engines 2 × 640 → 572 each → 512
    const d = g.step(input(0, 3000, ws, { sampled: true }))
    expect(g.state?.enginesMb).toBe(1280)
    expect([...d.budgets.values()]).toEqual([512, 512])
    // a worker that has not loaded its nodes yet will: the same budgets
    const h = createMemoryGovernor(options)
    const fresh = worker(1, { heapMb: 60, liveMb: 60, engineMb: 0, answered: false })
    // (the pool is 680 MB smaller, the engines are the same: (1744 − 1280) / 2 → 256, the least)
    const e = h.step(input(0, 3000, [loaded(0), fresh], { sampled: true }))
    expect(h.state?.enginesMb).toBe(1280)
    expect([...e.budgets.values()]).toEqual([MIN_BUDGET, MIN_BUDGET])
    // before anything was measured the estimate is set aside
    const k = createMemoryGovernor(options)
    k.step(input(0, 9000, [fresh]))
    expect(k.state?.enginesMb).toBe(1300)
  })

  it("stops a worker that answered no query batch yet first: it holds no page", () => {
    const g = createMemoryGovernor(options)
    const ws = [
      loaded(0, { unit: "query", bufferedMb: 40 }),
      worker(1, { heapMb: 60, liveMb: 60, engineMb: 200, answered: false, unit: "query" }),
    ]
    const d = g.step(input(0, 600, ws, { sampled: true }))
    expect(d.zone).toBe("red")
    expect(d.shed).toEqual({ id: 1, own: false })
    // none left that holds nothing: the largest – its engine counts
    const h = createMemoryGovernor(options)
    const both = [loaded(0, { unit: "query", heapMb: 400 }), loaded(1, { unit: "query" })]
    expect(h.step(input(0, 600, both, { sampled: true })).shed?.id).toBe(0)
  })

  it("doesn't count an engine's growth as a try of the pages", () => {
    const g = createMemoryGovernor(options)
    // (its engine loaded 2.6 GB since the batch was sent, its heap grew by 100 MB)
    const ws = [
      worker(0, {
        heapMb: 500,
        engineMb: 2600,
        budgetMb: 512,
        unit: "query",
        unitHeapMb: 400,
        unitBudgetMb: 1024,
        answered: true,
      }),
      loaded(1),
    ]
    expect(g.step(input(0, 600, ws, { sampled: true })).shed).toEqual({ id: 0, own: false })
  })

  it("counts a heap that outgrew its budget as a try of the pages – the estimate's engine is no measure of it", () => {
    const g = createMemoryGovernor(options)
    // (its heap grew from 400 to 1500 MB under a budget of 1024 MB: by more than half the budget,
    // to more than 1.25 × the budget. Of the 1500 MB estimated for a worker 1300 MB are its
    // engine's: a heap is measured by the other 200 MB, at least by its budget)
    const ws = [
      worker(0, {
        heapMb: 1500,
        engineMb: 640,
        budgetMb: 512,
        unit: "query",
        unitHeapMb: 400,
        unitBudgetMb: 1024,
        answered: true,
      }),
      loaded(1),
    ]
    expect(g.step(input(0, 600, ws, { sampled: true })).shed).toEqual({ id: 0, own: true })
  })

  it("counts a retiring worker's engine as memory that comes back, too", () => {
    const g = createMemoryGovernor(options)
    // (two workers and one that retires, 100 MB of heap and 640 MB of engine each; a worker
    // needs 765 MB. Low on memory – 1700 MB free, less than twice the reserve – with a pool of
    // 1700 + 1480 − 2 × 900 − 256 = 1124 MB: with the 740 MB that come back 932 MB each. With
    // the heap's 100 MB alone it were 612 MB each, and one more would retire)
    const ws = [loaded(0), loaded(1), loaded(2, { retiring: true })]
    let retired: number[] = []
    for (let t = 0; t <= 5000; t += 250)
      retired = retired.concat(g.step(input(t, 1700, ws, { sampled: true })).retire)
    expect(g.state?.zone).toBe("yellow")
    expect(g.state?.retiringMb).toBe(740)
    expect(retired).toEqual([])
  })

  it("retires the worker that holds the most first, its engine counted", () => {
    const g = createMemoryGovernor(options)
    // (the system slows down for memory: after a second of it one retires. Worker 0 has the
    // larger heap, 300 MB; worker 1 holds more – 100 MB of heap and 640 MB of engine)
    const ws = [worker(0, { heapMb: 300, answered: true }), loaded(1)]
    let retired: number[] = []
    for (let t = 0; t <= 1000; t += 250) {
      const at = input(t, 9000, ws, { sampled: true })
      const d = g.step({ ...at, sample: { ...at.sample, pressureLevel: "critical" } })
      retired = retired.concat(d.retire)
    }
    expect(retired).toEqual([1])
  })

  it("starts a later run by what the workers of the first one needed", () => {
    const g = createMemoryGovernor(options)
    const sample = { availMb: 6000, ownMb: 600, limitMb: 30000, ageMs: 0 }
    // by the estimate: (6000 − 2 × 900 − 256) / 1628
    expect(g.initialCount(sample, true)).toBe(2)
    g.step(input(0, 4000, [loaded(0)], { sampled: true }))
    // measured: 765 MB and 128 MB beside
    expect(g.initialCount(sample, true)).toBe(4)
    // (their heap budgets: a share of the room – 6000 − 2 × 900 − 256 – less the engine)
    expect(g.initialBudget(sample, 4, 3600, true)).toBe(320)
    expect(g.initialBudget(sample, 2, 3600, true)).toBe(1280)
  })
})

// ---- a start that was too many: the build keeps to fewer workers for a while ----------------------

describe("memory governor: after a start that was too many", () => {
  const ws = (n: number) =>
    Array.from({ length: n }, (_, id) => worker(id, { answered: true, unit: "query" }))
  const psi = (us: number, availMb = 9000) => ({
    availMb,
    ownMb: 2000,
    limitMb: 30000,
    ageMs: 0,
    psiSomeUs: us,
  })
  /** steps with `n` workers until one starts: when, and how many */
  const untilSpawn = (
    g: ReturnType<typeof createMemoryGovernor>,
    from: number,
    to: number,
    n: number,
    availMb = 9000,
  ) => {
    for (let t = from; t <= to; t += 250) {
      const d = g.step(input(t, availMb, ws(n), { sampled: true }))
      if (d.spawn) return { t, added: d.spawn }
    }
    return undefined
  }
  /** the system slows down for memory from `from` on: steps until workers retire */
  const untilRetire = (
    g: ReturnType<typeof createMemoryGovernor>,
    from: number,
    n: number,
    availMb = 9000,
  ) => {
    for (let t = from; t <= from + 10_000; t += 250) {
      const d = g.step(input(t, availMb, ws(n), { sample: psi((t - from) * 500, availMb) }))
      if (d.retire.length) return { t, retired: d.retire.length }
    }
    return undefined
  }
  /** memory as it is free in these cases, as a later run of the build finds it */
  const sample = { availMb: 9000, ownMb: 2000, limitMb: 30000, ageMs: 0 }
  /**
   * A build of two workers that a stall left with one: 20 s later the second starts again (it is
   * ready a tick later), the system slows down again, and 1.75 s after that start one of the two
   * retires – a start that was too many, the build keeps to its one worker. The governor, when
   * the worker started and when one retired (ms).
   */
  const undone = (maxWorkers: number) => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers, needMb: 512 })
    const first = untilRetire(g, 0, 2)!
    const start = untilSpawn(g, first.t + 250, first.t + 60_000, 1)!
    const starting = worker(1, { starting: true, heapMb: 0, liveMb: 0 })
    g.step(input(start.t + 250, 9000, [...ws(1), starting], { sampled: true }))
    const stop = untilRetire(g, start.t + 500, 2)!
    return { g, start: start.t, stop: stop.t }
  }

  it("runs fewer workers than a start made when one had to stop soon after it – for a while", () => {
    // 2 workers, the 2 the start left out follow; 10 s later the system slows down: one retires
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    expect(untilSpawn(g, 0, 10_000, 2)).toEqual({ t: 0, added: 2 })
    const stop = untilRetire(g, 10_000, 4)!
    expect(stop.retired).toBe(1)
    // memory is free again, as it was before that start: no fourth worker for two minutes
    const again = untilSpawn(g, stop.t + 250, 400_000, 3)!
    expect(again.t).toBeGreaterThanOrEqual(stop.t + 120_000)
    expect(again.added).toBe(1)
    // … unless other processes free what a worker takes: then at once (after the cooldown)
    const g2 = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    untilSpawn(g2, 0, 10_000, 2)
    const stop2 = untilRetire(g2, 10_000, 4)!
    const freed = untilSpawn(g2, stop2.t + 250, 400_000, 3, 12_000)!
    expect(freed.t).toBeLessThan(stop2.t + 60_000)
    // a stall stops one worker every 5 s – more than the start added: it is one start that went
    // wrong, however many workers stop after it, and the workers that ran before it are not
    // what was too many. They are all back once the wait after the stops (160 s) is over – a
    // ceiling at the workers left, held twice as long with every stop, kept the build at one
    // worker for 16 minutes
    const g3 = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    expect(untilSpawn(g3, 0, 10_000, 3)).toEqual({ t: 0, added: 2 })
    let n = 5
    let last = 0
    for (let t = 10_000; t <= 40_000; t += 250) {
      const d = g3.step(input(t, 9000, ws(n), { sample: psi((t - 10_000) * 500) }))
      n -= d.retire.length
      if (d.retire.length) last = t
    }
    expect(n).toBe(1)
    const times: number[] = []
    for (let t = 40_250; t <= 400_000 && n < 5; t += 250) {
      const d = g3.step(input(t, 9000, ws(n), { sampled: true, sample: psi(15_000_000) }))
      if (d.spawn) times.push(t)
      n += d.spawn
    }
    expect(n).toBe(5)
    expect(times[0]).toBeGreaterThanOrEqual(last + 160_000)
    expect(times.at(-1)).toBeLessThan(last + 200_000)
    // a later run of the same build starts no more workers than that either
    const g4 = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    expect(g4.initialCount(sample, true)).toBe(4)
    untilSpawn(g4, 0, 10_000, 2)
    const stop4 = untilRetire(g4, 10_000, 4)!
    expect(g4.initialCount(sample, true)).toBe(3)
    // (and all of them again once the wait is over)
    untilSpawn(g4, stop4.t + 250, 400_000, 3)
    expect(g4.initialCount(sample, true)).toBe(4)
  })

  it("lets all its workers run again once two minutes passed without a stop, one at a time", () => {
    const { g, start, stop } = undone(5)
    expect([start, stop]).toEqual([21_250, 23_000])
    // (the four above the one that runs come back as after any stop, one after the other – each
    // is ready at once here: a tick apart. With one worker more per wait the fifth was back
    // after 8 minutes)
    const back: ReturnType<typeof untilSpawn>[] = []
    for (let n = 1; n < 5; n++)
      back.push(untilSpawn(g, (back.at(-1)?.t ?? stop) + 250, stop + 600_000, n))
    expect(back).toEqual([0, 250, 500, 750].map((ms) => ({ t: stop + 120_000 + ms, added: 1 })))
    // a later run of the build starts with that one worker while the two minutes last, and
    // with all that fit from then on
    const later = undone(5)
    expect(untilSpawn(later.g, later.stop + 250, later.stop + 119_750, 1)).toBeUndefined()
    expect(later.g.initialCount(sample, true)).toBe(1)
    later.g.step(input(later.stop + 120_000, 9000, ws(1), { sampled: true }))
    expect(later.g.initialCount(sample, true)).toBe(5)
  })

  it("counts the two minutes from the last stop soon after a start – a stall long after it does not begin them again", () => {
    // 3 workers, the 2 the start left out follow; 10 s later the system slows down and one
    // retires: 4 may run
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    expect(untilSpawn(g, 0, 10_000, 3)).toEqual({ t: 0, added: 2 })
    const stop = untilRetire(g, 10_000, 5)!
    expect(untilSpawn(g, stop.t + 250, 99_750, 4)).toBeUndefined()
    // it slows down once more, 100 s after the start: that stop is not put down to the start
    // (the next start waits 40 s as before, not 80 s), and it says nothing about a fifth worker
    // either. The fourth is back 40 s later – the two minutes are over by then, the fifth
    // follows at once. (With any stop beginning them again it came 80 s later, and a machine
    // that stalls every two minutes for other reasons never got its last worker back.)
    const next = untilRetire(g, 100_000, 4)!
    expect(g.cooldown).toBe(40)
    expect(next.t + 40_000).toBeGreaterThan(stop.t + 120_000)
    expect(untilSpawn(g, next.t + 250, 400_000, 3)).toEqual({ t: next.t + 40_000, added: 1 })
    expect(untilSpawn(g, next.t + 40_250, 400_000, 4)).toEqual({ t: next.t + 40_250, added: 1 })
    // a stall that stops a second worker 5 s after the first: one start that went wrong (4 may
    // run still), and the two minutes count from the second stop
    const h = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    untilSpawn(h, 0, 10_000, 3)
    const stops: number[] = []
    for (let t = 10_000, n = 5; n > 3; t += 250) {
      const d = h.step(input(t, 9000, ws(n), { sample: psi((t - 10_000) * 500) }))
      n -= d.retire.length
      if (d.retire.length) stops.push(t)
    }
    expect(stops[1] - stops[0]).toBe(5000)
    // (the fourth after the 80 s a start waits now, the fifth when the two minutes are over)
    expect(untilSpawn(h, stops[1] + 250, 400_000, 3)).toEqual({ t: stops[1] + 80_000, added: 1 })
    expect(untilSpawn(h, stops[1] + 80_250, 400_000, 4)).toEqual({
      t: stops[1] + 120_000,
      added: 1,
    })
    // the same for a stall of its own 45 s after the start: within the minute after it
    const k = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    untilSpawn(k, 0, 10_000, 3)
    untilRetire(k, 10_000, 5)
    const second = untilRetire(k, 45_000, 4)!
    expect(untilSpawn(k, second.t + 250, 400_000, 3)).toEqual({ t: second.t + 80_000, added: 1 })
    expect(untilSpawn(k, second.t + 80_250, 400_000, 4)).toEqual({
      t: second.t + 120_000,
      added: 1,
    })
  })

  it("waits twice as long after every further start that ends so, 32 minutes at most", () => {
    const { g, stop } = undone(2)
    // (as soon as the wait is over the second worker starts, and the system slows down again:
    // six such starts – without the limit of 32 minutes the sixth waited 64)
    const waits: number[] = []
    for (let k = 0, last = stop; k < 6; k++) {
      const start = untilSpawn(g, last + 250, last + 4_000_000, 1)
      const retired = start && untilRetire(g, start.t + 250, 2)
      if (!retired) break
      waits.push((start.t - last) / 1000)
      last = retired.t
    }
    expect(waits).toEqual([120, 240, 480, 960, 1920, 1920])
  })

  it("takes one worker more as soon as other processes freed what one takes", () => {
    // (what a worker takes: the 250 MB measured – 1.25 × its live heap – and 128 MB beside.)
    // 300 MB more than when the worker retired: nothing before the two minutes are over
    const less = undone(4)
    expect(untilSpawn(less.g, less.stop + 250, 400_000, 1, 9300)?.t).toBe(less.stop + 120_000)
    // 400 MB more: a second worker, after the 40 s the next start waits now – and no third one
    // for the same memory
    const { g, stop } = undone(4)
    expect(untilSpawn(g, stop + 250, 400_000, 1, 9400)).toEqual({ t: stop + 40_000, added: 1 })
    expect(untilSpawn(g, stop + 40_250, 400_000, 2, 9400)).toEqual({
      t: stop + 120_000,
      added: 1,
    })
    // memory that was there for the start already is not freed memory: a start made with 400 MB
    // more free than when its worker had to stop gets no second try for the same 400 MB (other
    // processes whose memory comes and goes every minute had the build try, and stop, a worker
    // each time) – only for what one takes on top of them. Nor is memory that was free when the
    // worker had to stop. (Seconds after the stop at which the second worker starts again, for
    // the MB free at the start, at the stop and afterwards.)
    const again = (atStart: number, atStop: number, after: number) => {
      const c = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
      const first = untilRetire(c, 0, 2)!
      const start = untilSpawn(c, first.t + 250, first.t + 60_000, 1, atStart)!
      const starting = worker(1, { starting: true, heapMb: 0, liveMb: 0 })
      c.step(input(start.t + 250, atStop, [...ws(1), starting], { sampled: true }))
      const stopped = untilRetire(c, start.t + 500, 2, atStop)!
      return (untilSpawn(c, stopped.t + 250, 400_000, 1, after)!.t - stopped.t) / 1000
    }
    expect(again(9400, 9000, 9400)).toBe(120)
    expect(again(9400, 9000, 9800)).toBe(40)
    expect(again(9000, 9400, 9400)).toBe(120)
    expect(again(9000, 9400, 9800)).toBe(40)
  })

  it("keeps to the workers a stop left, at least to those that ran before the start", () => {
    // a start of three, and the stop takes one worker: the three that are left may run – a
    // later run of the build starts 3, not the 1 that ran before
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    expect(untilSpawn(g, 0, 10_000, 1)).toEqual({ t: 0, added: 3 })
    expect(untilRetire(g, 10_000, 4)?.retired).toBe(1)
    expect(g.initialCount(sample, true)).toBe(3)
    // a start of one, and the stop takes two workers: the three that ran before it were not
    // too many. (What the build holds is not free: free and own memory are 4400 MB together
    // throughout – more than that were memory other processes freed, see above)
    const h = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    /** steps `h` with `n` workers and `availMb` free until workers start or retire */
    const until = (from: number, to: number, n: number, availMb: number) => {
      for (let t = from; t <= to; t += 250) {
        const now = { availMb, ownMb: 4400 - availMb, limitMb: 30000, ageMs: 0 }
        const d = h.step(input(t, availMb, ws(n), { sampled: true, sample: now }))
        if (d.spawn || d.retire.length) return { t, added: d.spawn, retired: d.retire.length }
      }
      return undefined
    }
    // 2400 MB free: the fourth fits – (2400 + 900 − 2 × 900 − 256 − 128) / 4 ≥ the 250 MB
    // measured
    expect(until(0, 0, 3, 2400)).toEqual({ t: 0, added: 1, retired: 0 })
    // with it the build holds 900 MB more: 1500 MB are free, less than twice the reserve, and
    // the pool – 1500 + 1200 − 2 × 900 − 256 = 644 MB – is enough for two
    expect(until(250, 10_000, 4, 1500)).toEqual({ t: 1250, added: 0, retired: 2 })
    // without those two 2700 MB are free: the third is back after the 40 s a start waits now,
    // the fourth only when two minutes passed
    expect(until(1500, 400_000, 2, 2700)).toEqual({ t: 41_250, added: 1, retired: 0 })
    expect(until(41_500, 400_000, 3, 2400)).toEqual({ t: 121_250, added: 1, retired: 0 })
  })

  it("puts a stop in a later run's first minute down to no start of the run before", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    // a first run with one worker and 2.8 GB free: two more fit by what was measured, and start
    expect(untilSpawn(g, 0, 10_000, 1, 2800)).toEqual({ t: 0, added: 2 })
    // a second run of the build starts 21 s later with 9 GB free: 5 workers, none of them
    // started by the governor
    expect(g.initialCount(sample, true)).toBe(5)
    expect(untilSpawn(g, 21_000, 29_750, 5)).toBeUndefined()
    // the system slows down and one of them retires, 31 s after the first run's start – not
    // that start's doing: the next start waits the 20 s after any stop, not 40 s, and the
    // build is not kept to 4 workers for two minutes
    const stop = untilRetire(g, 30_000, 5)!
    expect(stop.t).toBe(31_250)
    expect(g.cooldown).toBe(20)
    expect(untilSpawn(g, stop.t + 250, 400_000, 4)).toEqual({ t: stop.t + 20_000, added: 1 })
  })
})

// ---- a model of a container whose workers load their nodes ----------------------------------------

/**
 * Simulates a build in a container of `limit` MB: the main thread takes `main` MB (130 MB more
 * while it bundles, from the first second to the sixth); a worker is ready 0.5 s after it started and takes 110 MB then,
 * `heap` MB once it works, and loads `engine` MB of nodes in `loadS` seconds with its first batch –
 * published as it loads. The first worker runs the pilot batch. A retiring worker drops its engine
 * and stops a second later. Returns what happened.
 */
function simulateEngines(o: {
  limit: number
  plan: { needMb: number; engineMb: number; workerMb: number }
  engine: number
  heap: number
  main?: number
  loadS?: number
  seconds?: number
}) {
  const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, ...o.plan })
  const loadS = o.loadS ?? 2
  interface W {
    id: number
    startsAt: number
    loaded: number
    retiring: boolean
    stopsAt?: number
  }
  let ws: W[] = []
  let nextId = 0
  const mainAt = (t: number) => (o.main ?? 255) + (t >= 1 && t < 6 ? 130 : 0)
  const ready = (w: W, t: number) => t >= w.startsAt + 0.5
  const heapOf = (w: W, t: number) => (ready(w, t) ? o.heap : 0)
  const own = (t: number) =>
    mainAt(t) + ws.reduce((n, w) => n + (ready(w, t) ? 110 + heapOf(w, t) + w.loaded : 40), 0)
  const sample = (t: number) => ({
    availMb: Math.max(0, o.limit - own(t)),
    ownMb: own(t),
    limitMb: o.limit,
    ageMs: 0,
  })
  const n0 = Math.max(1, g.initialCount(sample(0)))
  for (let i = 0; i < n0; i++) ws.push({ id: nextId++, startsAt: 0, loaded: 0, retiring: false })
  const pilot = ws[0]!
  let minAvail = Infinity
  let sheds = 0
  let retires = 0
  let spawns = 0
  const counts: number[] = []
  for (let ms = 0; ms <= (o.seconds ?? 40) * 1000; ms += 250) {
    const t = ms / 1000
    for (const w of ws) {
      if (w.retiring) {
        w.loaded = 0
        w.stopsAt ??= t + 1
      } else if (ready(w, t)) w.loaded = Math.min(o.engine, w.loaded + (o.engine / loadS) * 0.25)
    }
    ws = ws.filter((w) => w.stopsAt === undefined || t < w.stopsAt)
    minAvail = Math.min(minAvail, o.limit - own(t))
    const d = g.step({
      t: ms,
      sample: sample(t),
      bundlesReady: t >= 6,
      pending: 1e6,
      queriedPerSec: 300 * ws.length,
      sampled: pilot.loaded >= o.engine,
      workers: ws.map((w) => ({
        id: w.id,
        starting: !ready(w, t),
        retiring: w.retiring,
        heapMb: heapOf(w, t),
        engineMb: w.loaded,
        // (told every 2000 nodes: known as soon as the load is under way)
        aheadMb: w.loaded > 0 ? o.engine - w.loaded : 0,
        liveMb: heapOf(w, t),
        answered: w.loaded >= o.engine,
        bufferedMb: 0,
        budgetMb: 256,
        capMb: 3600,
        unit: "query" as const,
        finalAttempt: false,
      })),
    })
    if (d.shed) {
      ws = ws.filter((w) => w.id !== d.shed!.id)
      sheds++
    }
    for (const id of d.retire) {
      const w = ws.find((x) => x.id === id)
      if (w) w.retiring = true
      retires++
    }
    for (let k = 0; k < d.spawn; k++) {
      ws.push({ id: nextId++, startsAt: t, loaded: 0, retiring: false })
      spawns++
    }
    counts.push(ws.filter((w) => !w.retiring).length)
  }
  return { n0, counts, final: counts.at(-1)!, minAvail, sheds, retires, spawns }
}

describe("memory governor on a model of a container whose workers load their nodes", () => {
  // (what planQueryWorkers estimates for these sites, see utils.test.ts)
  const small = { plan: { needMb: 173, engineMb: 74, workerMb: 301 }, engine: 70, heap: 50 }
  const large = {
    plan: { needMb: 1149, engineMb: 953, workerMb: 1277 },
    engine: 642,
    heap: 100,
    main: 700,
  }

  it("runs a small site with several workers in a small container", () => {
    const at = (limit: number) => simulateEngines({ ...small, limit, loadS: 0.5 })
    expect(at(2000)).toMatchObject({ n0: 3, final: 3, sheds: 0, retires: 0 })
    expect(at(1500)).toMatchObject({ n0: 2, final: 3, sheds: 0, retires: 0 })
    expect(at(1200)).toMatchObject({ n0: 1, sheds: 0, retires: 0 })
    expect(at(1200).final).toBeGreaterThanOrEqual(2)
    expect(at(1000)).toMatchObject({ n0: 1, final: 2, sheds: 0, retires: 0 })
    for (const limit of [2000, 1500, 1200, 1000])
      expect(at(limit).minAvail).toBeGreaterThan(memoryReserveMb(limit))
  })

  it("starts only as many workers as the nodes they load fit, and stops none", () => {
    const at = (limit: number) => simulateEngines({ ...large, limit })
    expect(at(16000)).toMatchObject({ n0: 3, final: 3, spawns: 0 })
    expect(at(6500)).toMatchObject({ n0: 3, final: 3, spawns: 0 })
    // one first, the others once it is known what one needs
    expect(at(4500)).toMatchObject({ n0: 1, final: 3 })
    expect(at(3500)).toMatchObject({ n0: 1, final: 2 })
    expect(at(2500)).toMatchObject({ n0: 1, final: 1, spawns: 0 })
    for (const limit of [16000, 6500, 4500, 3500, 2500]) {
      const r = at(limit)
      expect([r.sheds, r.retires]).toEqual([0, 0])
      expect(r.minAvail).toBeGreaterThan(memoryReserveMb(limit))
    }
  })

  it("holds when the estimate was far too low: the nodes are larger than any node measured", () => {
    // (estimated 301 MB a worker, each loads 900 MB. Three start in 5.2 GB, and stay; in 4.5 GB
    // they fit, but leave too little free: one retires, none is stopped)
    const low = { plan: small.plan, engine: 900, heap: 100 }
    expect(simulateEngines({ ...low, limit: 5200 })).toMatchObject({
      n0: 3,
      final: 3,
      sheds: 0,
      retires: 0,
    })
    expect(simulateEngines({ ...low, limit: 4500 })).toMatchObject({
      n0: 3,
      final: 2,
      sheds: 0,
      retires: 1,
    })
    // in 3 GB and in 2 GB they don't fit: workers are stopped as soon as their engines tell what
    // their loads will take – before the memory is gone, also when they load at 900 MB/s each
    // (measured: about 300 MB/s; three that take all there is within one tick can't be stopped)
    for (const limit of [3000, 2000])
      for (const loadS of [4, 2, 1]) {
        const tight = simulateEngines({ ...low, limit, loadS })
        expect(tight.n0, `${limit} MB, ${loadS} s`).toBe(3)
        expect(tight.sheds, `${limit} MB, ${loadS} s`).toBeGreaterThan(0)
        expect(tight.final, `${limit} MB, ${loadS} s`).toBeGreaterThanOrEqual(1)
        // (the reserve stays free, less what one tick of loading takes)
        expect(tight.minAvail, `${limit} MB, ${loadS} s`).toBeGreaterThan(
          memoryReserveMb(limit) / 2,
        )
      }
  })
})
