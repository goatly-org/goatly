import { describe, expect, it } from "vitest"
import {
  createMemoryGovernor,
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
      for (let t = 0; t <= 10_000; t += 250) any ||= h.step(input(t, 9000, workers, more)).spawn
      return any
    }
    expect(decide({}, [worker(0), worker(1, { starting: true })])).toBe(false)
    const k = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    let few = false
    for (let t = 0; t <= 10_000; t += 250) few ||= k.step(input(t, 9000, ws, { pending: 50 })).spawn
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
        expect(d.spawn).toBe(false)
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
  pages?: number
  reclaimable?: number
  reclaimBelow?: number
  thrash?: boolean
  psi?: (t: number) => number
  /**
   * page queries in WASM: a ready worker's heap is `heap(t)` MB, whatever its budget (no data layer
   * to cache), and each worker takes `overhead` MB beside it; the governor's prior and learning
   */
  wasm?: { heap: (t: number) => number; overhead: number; needMb: number; learnNeed: boolean }
}) {
  const runtime = options.runtime ?? "node"
  const f = runtime === "bun" ? 1.7 : 1.2
  const wasm = options.wasm
  const g = createMemoryGovernor({
    runtime,
    maxWorkers: options.maxWorkers ?? 5,
    needMb: wasm?.needMb ?? 512,
    learnNeed: wasm?.learnNeed,
  })
  const main = 700
  const own = (ws: PlantWorker[]) =>
    main + ws.reduce((n, w) => n + f * w.heap + (wasm?.overhead ?? 0), 0) + 100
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
      if (wasm) w.heap = wasm.heap(t)
      else {
        w.heap = Math.min(w.heap + 0.25 * 400, 0.95 * w.budget + 50)
        if (ms % 500 === 0 && w.heap >= 0.85 * w.budget) w.heap = Math.min(250, w.heap)
      }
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
      liveMb: wasm ? w.heap : Math.min(w.heap, 250),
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
    if (d.spawn) {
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
    // (2.6 GB free of 16 GB: room for one worker; the OS frees up to 4 GB of the others' once
    // less than 1.3 GB is free – what is left free without asking is 2 × the reserve, 1 GB, plus
    // the main thread's room)
    const r = simulate({
      limit: 16384,
      others: () => 13000,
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
  })

  it("gives way down to one worker when others take almost everything", () => {
    const others = (t: number) => 20000 + Math.max(0, Math.min(7500, (t - 30) * 500))
    const r = simulate({ limit: 30000, others, seconds: 120 })
    expect(r.oom).toBe(0)
    expect(r.counts.at(-1)).toBe(1)
  })
})

describe("memory governor: what a worker needs", () => {
  /** a governor stepped every 250 ms with ready workers of `liveMb` (heap and WASM memory) */
  function stepped(options: { needMb: number; learnNeed?: boolean; runtime?: "node" | "bun" }) {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, ...options })
    let t = 0
    return {
      g,
      run(
        seconds: number,
        liveMb: number | ((t: number) => number),
        workers = 2,
        bundlesReady = true,
      ) {
        for (let i = 0; i < 4 * seconds; i++, t += 250) {
          const mb = typeof liveMb === "number" ? liveMb : liveMb(t)
          const ws = Array.from({ length: workers }, (_, id) =>
            worker(id, { heapMb: mb, liveMb: mb, budgetMb: 2048 }),
          )
          g.step(input(t, 20000, ws, { bundlesReady }))
        }
        return g.state!.needMb
      },
    }
  }

  it("keeps the prior until a ready worker reported for a few seconds, then follows the reports (WASM)", () => {
    const { run } = stepped({ needMb: 256, learnNeed: true })
    // (1.25 × 60 + 32 = 107 MB: below the prior for the first 5 s, then the learned need)
    expect(run(4, 60)).toBe(256)
    expect(run(2, 60)).toBeCloseTo(107, 0)
    // a peak counts at once and decays (half-life 60 s) down to what the workers use now
    expect(run(0.25, 200)).toBeCloseTo(282, 0)
    expect(run(60, 60)).toBeCloseTo(1.25 * 100 + 32, 0)
    expect(run(240, 60)).toBeCloseTo(107, 0)
    // (at least 64 MB)
    expect(run(600, 10)).toBe(64)
  })

  it("keeps the prior while the bundles are built: the workers haven't loaded their renderers", () => {
    const { run } = stepped({ needMb: 256, learnNeed: true })
    // (queries only, results buffered: 30 MB live)
    expect(run(30, 30, 2, false)).toBe(256)
    // (the renderer: 80 MB) – the prior until a worker reported with the bundles built for 5 s
    expect(run(4, 80)).toBe(256)
    expect(run(2, 80)).toBeCloseTo(1.25 * 80 + 32, 0)
  })

  it("learns with Bun's larger margin and overhead, never below the prior (Bun)", () => {
    const { run } = stepped({ needMb: 256, learnNeed: true, runtime: "bun" })
    expect(run(30, 60)).toBe(256)
    // (1.7 × 200 + 64)
    expect(run(0.25, 200)).toBeCloseTo(404, 0)
  })

  it("blames a worker's pages by the JS path's need also in WASM", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    g.setNeed(256, true)
    // (a worker on a 256 MB budget grew from 80 to 600 MB on one batch: below 1.25 × 512)
    const grown = (heapMb: number) =>
      worker(0, { heapMb, liveMb: 80, budgetMb: 256, unit: "query", unitHeapMb: 80 })
    const other = worker(1, { heapMb: 80, liveMb: 80, budgetMb: 256 })
    g.step(input(0, 20000, [grown(80), other]))
    const d = g.step(input(250, 100, [grown(600), other]))
    expect(d.shed).toEqual({ id: 0, own: false })
  })

  it("only raises the prior by the reports when the page queries run in JS", () => {
    const { run } = stepped({ needMb: 512 })
    expect(run(10, 60)).toBe(512)
    expect(run(10, 600)).toBeGreaterThan(700)
  })

  it("switches to a run's prior and keeps what the workers reported", () => {
    const { g, run } = stepped({ needMb: 512 })
    expect(run(10, 60)).toBe(512)
    g.setNeed(256, true)
    expect(run(0.25, 60)).toBeCloseTo(107, 0)
    // (starting workers by it: (3000 − 1800 − 256) / (1.25 × 107) = 7 → the most, 4)
    expect(g.initialCount({ availMb: 3000, ownMb: 600, limitMb: 30000, ageMs: 0 }, true)).toBe(4)
    g.setNeed(512, false)
    expect(run(0.25, 60)).toBe(512)
    expect(g.initialCount({ availMb: 3000, ownMb: 600, limitMb: 30000, ageMs: 0 }, true)).toBe(1)
  })

  it("starts a worker where one in JS wouldn't fit (WASM)", () => {
    const spawns = (options: { needMb: number; learnNeed?: boolean }) => {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, ...options })
      // (pool: 2300 + 80 − 1800 − 256 = 324 MB, 162 MB for each of two – less than 512 MB also
      // with all the probe takes, 675 MB)
      for (let t = 0; t <= 30_000; t += 250)
        if (g.step(input(t, 2300, [worker(0, { heapMb: 80, liveMb: 80 })])).spawn) return t
      return undefined
    }
    expect(spawns({ needMb: 512 })).toBeUndefined()
    expect(spawns({ needMb: 256, learnNeed: true })).toBeLessThanOrEqual(5000)
  })
})

describe("memory governor on a model of a 16 GB machine, page queries in WASM", () => {
  // (2.6 GB free: room for one worker that needs 512 MB; in WASM a worker's heap is 60–80 MB, and
  // it takes 32 MB beside it)
  const tight = { limit: 16384, others: () => 13000, seconds: 120 }
  const heap = (t: number) => 60 + 20 * Math.sin(t)

  it("starts as many workers as their reports say fit", () => {
    const js = simulate({
      ...tight,
      wasm: { heap, overhead: 32, needMb: 512, learnNeed: false },
    })
    const r = simulate({ ...tight, wasm: { heap, overhead: 32, needMb: 256, learnNeed: true } })
    // (by the prior of the JS path: as many as the probe makes room for, 512 MB each)
    expect(Math.max(...js.counts)).toBe(3)
    expect(r.n0).toBe(3)
    expect(r.counts[30 * 4]).toBe(5)
    expect(r.counts.at(-1)).toBe(5)
    expect(r.oom).toBe(0)
    expect(r.sheds + r.retires).toBe(0)
    expect(r.decisions.filter((d) => d.zone === "red")).toHaveLength(0)
  })

  it("gives way when the workers' heaps grow after all (queries that fall back to JS)", () => {
    // (from 40 s the heaps grow by 20 MB/s to 600 MB)
    const growing = (t: number) => (t < 40 ? heap(t) : Math.min(600, 60 + 20 * (t - 40)))
    const r = simulate({
      ...tight,
      wasm: { heap: growing, overhead: 32, needMb: 256, learnNeed: true },
    })
    expect(r.counts[39 * 4]).toBe(5)
    expect(r.oom).toBe(0)
    expect(r.counts.at(-1)).toBeLessThanOrEqual(2)
    expect(r.minAvail).toBeGreaterThan(0)
  })

  it("keeps its workers when other processes take what the probe left", () => {
    const others = (t: number) => 13000 + Math.max(0, Math.min(800, (t - 60) * 200))
    const r = simulate({
      ...tight,
      others,
      wasm: { heap, overhead: 32, needMb: 256, learnNeed: true },
    })
    expect(r.oom).toBe(0)
    expect(r.counts.at(-1)).toBeGreaterThanOrEqual(1)
  })
})
