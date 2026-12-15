import { describe, expect, it } from "vitest"
import {
  createMemoryGovernor,
  memoryFloorMb,
  MIN_BUDGET,
  waterLevel,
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
    sample: { availMb, ownMb: 2000, limitMb: 16384, ageMs: 0 },
    pending: 40000,
    queriedPerSec: 1000,
    bundlesReady: true,
    workers,
    ...more,
  }) satisfies GovernorInput

/**
 * steps a governor every 250 ms for `seconds`, or until it starts workers; returns the last decision
 */
function hold(
  g: ReturnType<typeof createMemoryGovernor>,
  from: number,
  seconds: number,
  at: (t: number) => GovernorInput,
) {
  let d: Decision | undefined
  for (let t = from; t <= from + seconds * 1000 && !d?.spawn; t += 250) d = g.step(at(t))
  return d!
}

describe("memory governor rules", () => {
  it("never gives up a floor of 4·√limit MB – or the reserve the user set", () => {
    expect(memoryFloorMb(1024)).toBe(128)
    expect(memoryFloorMb(4096)).toBe(256)
    expect(memoryFloorMb(16384)).toBe(512)
    expect(memoryFloorMb(65536)).toBe(1024)
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512, reserveMb: 4000 })
    g.step(input(0, 5000, [worker(0)]))
    expect(g.state?.reserveMb).toBe(4000)
    // (the margin for other processes starts at the floor: what is left free is twice that – but
    // never more than half of what the workers could have)
    expect(g.state?.freeTargetMb).toBe(4000 + (5000 + 300 - 4000) / 2)
    const auto = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    auto.step(input(0, 5000, [worker(0)]))
    expect(auto.state?.reserveMb).toBe(512)
    expect(auto.state?.freeTargetMb).toBe(1024)
  })

  it("shares a pool in equal parts, within what each needs and may get", () => {
    const shares = [
      { least: 128, most: 4000 },
      { least: 128, most: 4000 },
      { least: 128, most: 4000 },
    ]
    expect(waterLevel(3000, shares)).toBeCloseTo(1000, 0)
    // (one needs more than an equal part: the others share the rest)
    expect(waterLevel(3000, [{ least: 1600, most: 4000 }, ...shares.slice(1)])).toBeCloseTo(700, 0)
    // (one may not get an equal part: the others get more)
    expect(waterLevel(3000, [{ least: 128, most: 400 }, ...shares.slice(1)])).toBeCloseTo(1300, 0)
    expect(waterLevel(100, shares)).toBe(0)
    expect(waterLevel(1e6, shares)).toBe(4000)
  })

  it("starts as many workers as have a seat in the free memory", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    // a seat: 1.25 × 512 + 64 beside the heap = 704; left free: 2 × 512
    expect(g.initialCount({ availMb: 8700, ownMb: 600, limitMb: 16384, ageMs: 0 })).toBe(5)
    expect(g.initialCount({ availMb: 3600, ownMb: 600, limitMb: 16384, ageMs: 0 })).toBe(3)
    expect(g.initialCount({ availMb: 1200, ownMb: 600, limitMb: 16384, ageMs: 0 })).toBe(0)
    // (what the site's workers needed in the last build: 100 MB – a seat of 128 + 64)
    const learned = createMemoryGovernor({ runtime: "node", maxWorkers: 8, needMb: 100 })
    expect(learned.initialCount({ availMb: 1600, ownMb: 300, limitMb: 2048, ageMs: 0 })).toBe(6)
    // (a 1 GB container: 128 MB floor, as much margin)
    expect(learned.initialCount({ availMb: 650, ownMb: 300, limitMb: 1024, ageMs: 0 })).toBe(2)
    const fixed = createMemoryGovernor({
      runtime: "node",
      maxWorkers: 5,
      needMb: 512,
      reserveMb: 4000,
    })
    expect(fixed.initialCount({ availMb: 5000, ownMb: 600, limitMb: 30000, ageMs: 0 })).toBe(0)
  })

  it("gives the workers the pool as budgets, at once, in steps of 64 MB", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [worker(0, { budgetMb: 4000 }), worker(1, { budgetMb: 4000 })]
    // pool: 5000 free + 2 × 300 the heaps took − 1024 left free = 4576 → 2288 each
    const d = g.step(input(0, 5000, ws))
    expect(d.zone).toBe("green")
    expect(g.state?.poolMb).toBe(4576)
    expect(d.budgets.get(0)).toBe(2240)
    expect(d.budgets.get(1)).toBe(2240)
    // (raised at once, too: a budget is not memory taken)
    const up = g.step(input(250, 5000, [worker(0, { budgetMb: 1024 }), worker(1)]))
    expect(up.budgets.get(0)).toBe(2240)
  })

  it("counts what a heap took from the machine, not what it uses now", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // (a heap that was 900 MB and shrank to 300: V8 keeps the pages – the pool is the same)
    g.step(input(0, 5000, [worker(0, { heapMb: 300, paidMb: 900 }), worker(1, { paidMb: 300 })]))
    expect(g.state?.poolMb).toBe(5000 + 900 + 300 - 1024)
  })

  it("keeps budgets within a worker's cap, also below the least budget (a limit the user set)", () => {
    const g = createMemoryGovernor({ runtime: "bun", maxWorkers: 2, needMb: 512 })
    const ws = [
      worker(0, { capMb: 16, budgetMb: 16, heapMb: 40 }),
      worker(1, { capMb: 16, budgetMb: 16 }),
    ]
    for (const [i, availMb] of [9000, 1500, 600].entries())
      for (const [, b] of g.step(input(i * 250, availMb, ws)).budgets) expect(b).toBe(16)
  })

  it("gives a worker no less than it told it needs, and the others the rest", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // pool: 2000 + 3 × 300 − 1024 = 1876; worker 0 needs 800 MB: 1.25 × 800 = 1000
    const ws = [worker(0, { needMb: 800 }), worker(1), worker(2)]
    const d = g.step(input(0, 2000, ws))
    expect(d.budgets.get(0)).toBe(1024)
    expect(d.budgets.get(1)).toBe(384)
    expect(d.budgets.get(2)).toBe(384)
    // (results it holds for rendering come on top)
    const more = g.step(
      input(250, 2000, [worker(0, { needMb: 800, bufferedMb: 200 }), ws[1]!, ws[2]!]),
    )
    expect(more.budgets.get(0)).toBe(1216)
  })

  it("squeezes caches before workers have to go: a need that is not known counts as the least", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // (heaps of 900 MB, caches or not: the pool is 600 + 2700 − 1024 − … – each gets its share)
    const ws = [0, 1, 2].map((id) => worker(id, { heapMb: 900, liveMb: 900 }))
    const d = hold(g, 0, 5, (t) => input(t, 600, ws))
    expect(d.retire).toEqual([])
    expect(d.shed).toEqual([])
    for (const [, b] of d.budgets) expect(b).toBeLessThan(900)
    // … and pings the idle ones: a worker applies a budget at its next heap check
    const idle = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const first = idle.step(input(0, 600, [ws[0]!, { ...ws[1]!, unit: "query" }]))
    expect(first.ping).toEqual([0])
    // (at most every second)
    expect(idle.step(input(250, 600, [ws[0]!, { ...ws[1]!, unit: "query" }])).ping).toEqual([])
  })

  it("retires workers when what they told they need doesn't fit, after a moment", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    // beside the floor there is 700 + 4 × 600 − 512 = 2588; each needs 1.25 × 700 = 896 (64s):
    // 3 × 896 > 2588 ≥ 2 × 896
    const ws = [0, 1, 2, 3].map((id) =>
      worker(id, { heapMb: 600, needMb: 700, bufferedMb: id === 1 ? 50 : 0, unit: "query" }),
    )
    expect(g.step(input(0, 700, ws)).retire).toEqual([])
    expect(g.step(input(250, 700, ws)).zone).toBe("yellow")
    let retired: number[] = []
    for (let t = 500; t <= 1500 && !retired.length; t += 250)
      retired = g.step(input(t, 700, ws)).retire
    // (two at once – those without results to render first)
    expect(retired).toHaveLength(2)
    expect(retired).not.toContain(1)
    // workers that run stay while what they need fits beside the floor (the margin that is only
    // assumed keeps new ones from starting): 3 × 896 + 960 ≤ 1800 + 2400 − 512
    const stay = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    const kept = hold(stay, 0, 3, (t) => input(t, 1800, ws))
    expect(kept.zone).toBe("green")
    expect(kept.retire).toEqual([])
    expect(kept.spawn).toBe(0)
    // never the last one
    const one = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    expect(hold(one, 0, 5, (t) => input(t, 700, [worker(0, { needMb: 3000 })])).retire).toEqual([])
  })

  it("stops as many workers at once as it takes when memory runs out – never the last one unless it's dire", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    const ws = [
      worker(0, { heapMb: 900 }),
      worker(1, { heapMb: 2000, unit: "finish" }),
      worker(2, { heapMb: 1500, unit: "query" }),
      worker(3, { heapMb: 3000, unit: "query", finalAttempt: true }),
      worker(4, { heapMb: 100, unit: "query" }),
    ]
    // (100 MB free, the floor is 512: 412 MB are missing – the largest that may be stopped has more)
    const d = g.step(input(0, 100, ws))
    expect(d.zone).toBe("red")
    // (not the one saving its caches, not a page on its last try; its heap didn't grow since its
    // batch was sent: no try of its pages)
    expect(d.shed).toEqual([{ id: 2, own: false }])
    expect(d.spawn).toBe(0)
    // other processes take 3 GB within a tick: they may take as much again
    const fast = createMemoryGovernor({ runtime: "node", maxWorkers: 4, needMb: 512 })
    const many = [0, 1, 2, 3].map((id) => worker(id, { heapMb: 900, unit: "query" }))
    expect(fast.step(input(0, 5000, many)).shed).toEqual([])
    const hit = fast.step(input(250, 2000, many))
    expect(hit.zone).toBe("red")
    // (forecast: 2000 − 3000 < 512 – by 1512 MB: two workers of 900 MB and what is beside them)
    expect(hit.shed.map((x) => x.id)).toEqual([0, 1])
    // the last one that builds pages stays until half the floor is gone
    const one = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    expect(one.step(input(0, 400, [worker(0, { heapMb: 900 })])).shed).toEqual([])
    expect(one.step(input(250, 200, [worker(0, { heapMb: 900 })])).shed).toEqual([
      { id: 0, own: false },
    ])
    // (a worker on a page's last try is never stopped, and goes on building: the other one may go)
    const lastTry = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    expect(
      lastTry.step(
        input(0, 400, [
          worker(0, { heapMb: 3000, unit: "query", finalAttempt: true }),
          worker(1, { heapMb: 900, unit: "query" }),
        ]),
      ).shed,
    ).toEqual([{ id: 1, own: false }])
  })

  it("stops more workers on the next tick, also when the timer fires a little early", () => {
    for (const runtime of ["node", "bun"] as const) {
      const g = createMemoryGovernor({ runtime, maxWorkers: 4, needMb: 512 })
      const ws = [0, 1, 2, 3].map((id) => worker(id, { heapMb: 900, unit: "query" }))
      expect(g.step(input(0, 400, ws)).shed.map((x) => x.id)).toEqual([0])
      // (memory is still short: the next stop waits a tick on Node, two on Bun – timers of 250 ms
      // fire up to a few ms early)
      const next = runtime === "bun" ? 498 : 248
      if (runtime === "bun") expect(g.step(input(248, 400, ws.slice(1))).shed).toEqual([])
      expect(g.step(input(next, 400, ws.slice(1))).shed.map((x) => x.id)).toEqual([1])
    }
  })

  it("stops the workers that retire anyway first: the others go on building", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [
      worker(0, { heapMb: 900, unit: "query" }),
      worker(1, { heapMb: 300, retiring: true, unit: "query" }),
    ]
    g.step(input(0, 3000, ws))
    // (2.6 GB are gone within a tick: stopping the retiring one is not enough – but the last one
    // that builds pages stays while more than half the floor is free)
    const d = g.step(input(250, 400, ws))
    expect(d.zone).toBe("red")
    expect(d.shed.map((x) => x.id)).toEqual([1])
  })

  it("takes no measure of a worker that has not built pages yet", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // (ready, before the first page is queried: its heap of 35 MB tells nothing about its need –
    // no more workers start on that)
    const idle = [worker(0, { heapMb: 35, liveMb: 35 })]
    const waiting = hold(g, 0, 10, (t) => input(t, 2300, idle, { queriedPerSec: 0 }))
    expect(g.state!.needMb).toBe(512)
    expect(waiting.spawn).toBe(0)
    // once it built pages for a moment, its live heap bounds what it needs: seats of
    // 1.25 × 200 MB (64s) + 64 MB beside the heap
    const busy = [worker(0, { heapMb: 300, liveMb: 200, unit: "query" })]
    expect(g.step(input(10_250, 2300, busy)).spawn).toBe(0)
    expect(g.state!.needMb).toBe(512)
    const d = hold(g, 10_500, 5, (t) => input(t, 2300, busy))
    expect(g.state!.needMb).toBe(200)
    expect(g.state!.seatMb).toBe(256 + 64)
    expect(d.spawn).toBe(2)
  })

  it("counts a stopped worker's pages as tried only when its own heap grew far beyond its budget", () => {
    const at = (more: Partial<WorkerView>) => {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
      return g.step(
        input(0, 100, [worker(0, { unit: "query", ...more }), worker(1, { heapMb: 100 })]),
      ).shed[0]
    }
    expect(at({ heapMb: 2500, unitHeapMb: 400, unitBudgetMb: 1024 })).toEqual({ id: 0, own: true })
    // (the heap was that large when its batch was sent; or within its budget)
    expect(at({ heapMb: 2500, unitHeapMb: 2300, unitBudgetMb: 1024 })?.own).toBe(false)
    expect(at({ heapMb: 1100, unitHeapMb: 400, unitBudgetMb: 1024 })?.own).toBe(false)
  })

  it("forecasts the build's own growth, as far as the budgets let it grow", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = (heapMb: number, budgetMb: number) => [
      worker(0, { heapMb, budgetMb, unit: "query" }),
      worker(1, { heapMb, budgetMb, unit: "query" }),
    ]
    const sample = (availMb: number, ownMb: number): GovernorSample => ({
      availMb,
      ownMb,
      limitMb: 16384,
      ageMs: 0,
    })
    // the build grew by 600 MB within a tick, other processes took nothing; budgets leave room
    g.step({ ...input(0, 1600, ws(300, 2048)), sample: sample(1600, 2000) })
    g.step({ ...input(250, 1000, ws(600, 2048)), sample: sample(1000, 2600) })
    expect(g.state?.forecastMb).toBe(400)
    expect(g.state?.zone).toBe("red")
    // heaps at their budgets grow no further
    const full = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    full.step({ ...input(0, 1600, ws(300, 640)), sample: sample(1600, 2000) })
    full.step({ ...input(250, 1000, ws(600, 640)), sample: sample(1000, 2600) })
    expect(full.state?.forecastMb).toBe(920)
    expect(full.state?.zone).not.toBe("red")
  })

  it("starts several workers at once when their seats were free for a moment, and work is left", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    const ws = [worker(0, { heapMb: 150, liveMb: 120 })]
    // (watched for a moment before its numbers count: twice the time a start takes)
    expect(hold(g, 0, 1.5, (t) => input(t, 6000, ws)).spawn).toBe(0)
    const d = g.step(input(2000, 6000, ws))
    // a worker's heap holds 120 MB: seats of 192 MB + what is beside the heap – all 4 fit
    expect(d.spawn).toBe(4)
    // (a share of the pool each: (6000 + 150 − what is left free) / 5)
    expect(d.spawnBudgetMb).toBe(960)
    expect(d.note).toContain("starting 4 worker(s)")
    // little work left: the time they save is less than the time they take to start
    const few = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    expect(hold(few, 0, 5, (t) => input(t, 6000, ws, { pending: 1500 })).spawn).toBe(0)
    // … and at least a batch for each
    const last = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
    expect(
      hold(last, 0, 5, (t) => input(t, 6000, ws, { pending: 220, queriedPerSec: 10 })).spawn,
    ).toBe(3)
  })

  it("sets the seats of new workers aside first: they start once the memory is free", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // heaps full of caches at their budgets, 1024 MB left free: a pool of 2 × 1500
    const full = [0, 1].map((id) =>
      worker(id, { heapMb: 1500, liveMb: 1400, needMb: 300, budgetMb: 1536, unit: "query" }),
    )
    const d = hold(g, 0, 3, (t) => input(t, 1024, full))
    expect(d.spawn).toBe(0)
    // (the budgets leave the seat out: 2 × 1500 − a seat, shared by two)
    expect(d.budgets.get(0)).toBeLessThan(1400)
    // the caches were dropped: the memory is there, the worker starts
    const dropped = [0, 1].map((id) =>
      worker(id, {
        heapMb: 400,
        paidMb: 400,
        liveMb: 300,
        needMb: 300,
        budgetMb: 1280,
        unit: "query",
      }),
    )
    expect(hold(g, 3250, 0.5, (t) => input(t, 3224, dropped)).spawn).toBe(1)
  })

  it("asks a worker to drop its caches when only they may be in the way of one more (a probe)", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // two workers with caches in their heaps, not so many that they would drop them (budgets of
    // 2 GB) – what they need is not known: by their live heaps a third doesn't fit (2 × 1.25 ×
    // 1300 and a seat as large > 2 × 2048)
    const ws = [0, 1].map((id) =>
      worker(id, { heapMb: 1400, liveMb: id ? 1300 : 1200, budgetMb: 2048, unit: "query" }),
    )
    // (free: the pool of 2 × 2048 and what is left free, less what the heaps took)
    const free = 2 * 2048 + 1024 - 2 * 1400
    let probed: Decision | undefined
    let t = 0
    for (; t <= 5000 && !probed; t += 250) {
      const d = g.step(input(t, free, ws))
      expect(d.spawn).toBe(0)
      if (d.note.includes("probing")) probed = d
    }
    // (the one with the largest live heap gets a budget its live heap fills: it drops its caches)
    expect(probed?.budgets.get(1)).toBe(1472)
    expect(probed?.budgets.get(0)).toBeGreaterThanOrEqual(2048)
    // no answer (a worker checks its heap after a batch): the other one is asked, no one twice
    const notes: string[] = []
    for (; t <= 15000; t += 250) notes.push(g.step(input(t, free, ws)).note)
    expect(notes.filter((n) => n.includes("probing"))).toHaveLength(1)
    // it tells: 300 MB, and gave 1000 MB back – a third worker fits
    const told = [ws[0]!, { ...ws[1]!, needMb: 300, heapMb: 400, paidMb: 400, liveMb: 300 }]
    expect(hold(g, t, 1, (at) => input(at, free + 1000, told)).spawn).toBe(1)
  })

  it("waits twice as long before the next start when a start had to be undone", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const one = [worker(0, { heapMb: 150, liveMb: 120 })]
    const first = g.patience
    let t = 0
    for (; t <= 10_000; t += 250) if (g.step(input(t, 6000, one)).spawn) break
    expect(t).toBeLessThan(10_000)
    // the workers turn out to need more than there is (the build took what they hold: the capacity
    // is the same): one retires again
    const three = [0, 1, 2].map((id) => worker(id, { heapMb: 900, needMb: 2500, unit: "query" }))
    const later = (at: number, ws: WorkerView[]) => ({
      ...input(at, 3450, ws),
      sample: { availMb: 3450, ownMb: 4700, limitMb: 16384, ageMs: 0 },
    })
    let retired = 0
    for (t += 250; t <= 20_000 && !retired; t += 250)
      retired = g.step(later(t, three)).retire.length
    expect(retired).toBe(2)
    expect(g.patience).toBe(2 * first)
    // only a start that lasts brings it back
    hold(g, t, 60, (at) => later(at, three.slice(0, 1)))
    expect(g.patience).toBe(2 * first)
    const small = [0, 1].map((id) => worker(id, { heapMb: 300, needMb: 250, unit: "query" }))
    expect(hold(g, t + 60_250, 30, (at) => later(at, small)).spawn).toBe(1)
    hold(g, t + 90_500, 30, (at) => later(at, [...small, worker(2, { heapMb: 300, needMb: 250 })]))
    expect(g.patience).toBe(first)
  })

  it("caps the pool while the system stalls for memory, and lets go of the cap after", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [0, 1, 2].map((id) => worker(id, { heapMb: 1000, unit: "query" }))
    let psi = 0
    const at = (t: number, share: number) => {
      psi += share * 250_000
      return {
        ...input(t, 4000, ws),
        sample: { availMb: 4000, ownMb: 4000, limitMb: 16384, ageMs: 0, psiSomeUs: psi },
      }
    }
    hold(g, 0, 5, (t) => at(t, 0))
    const calm = g.state!.poolMb
    expect(g.state!.pressureMb).toBe(0)
    // a system that merely reclaims (2% of the time some task waits): nothing
    hold(g, 5250, 5, (t) => at(t, 0.02))
    expect(g.state!.pressureMb).toBe(0)
    // 30% of the time some task stalls – for longer than a moment (ln 2 s of stalls within 10 s:
    // after 2.3 s): the pool is what the workers hold (3000 MB), less 30% of it every second (but
    // for what a cap regains: it doubles in 10 s)
    hold(g, 10_500, 1.5, (t) => at(t, 0.3))
    expect(g.state!.stalled).toBeCloseTo(0.3, 1)
    expect(g.state!.pressureMb).toBe(0)
    hold(g, 12_250, 3, (t) => at(t, 0.3))
    expect(g.state!.poolMb).toBeLessThan(3000 * Math.exp(-0.2 * 2))
    expect(g.state!.poolMb).toBeGreaterThan(3000 * Math.exp(-0.3 * 2.5))
    // … down to where the workers' needs no longer fit: all but one retire
    const d = hold(g, 15_500, 10, (t) => at(t, 0.3))
    expect(g.state!.poolMb).toBeLessThan(2 * MIN_BUDGET)
    expect(d.zone).toBe("yellow")
    // without stalls the cap doubles every 10 s, until it is out of the way
    hold(g, 25_750, 20, (t) => at(t, 0))
    expect(g.state!.poolMb).toBeGreaterThan(3 * MIN_BUDGET)
    expect(g.state!.poolMb).toBeLessThan(calm)
    hold(g, 46_000, 60, (t) => at(t, 0))
    expect(g.state!.pressureMb).toBe(0)
    expect(g.state!.poolMb).toBeGreaterThanOrEqual(calm)
    // macOS tells a level instead
    const mac = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    hold(mac, 0, 5, (t) => ({
      ...input(t, 4000, ws),
      sample: { availMb: 4000, ownMb: 4000, limitMb: 16384, ageMs: 0, pressureLevel: "critical" },
    }))
    expect(mac.state!.poolMb).toBeLessThan(3000 * Math.exp(-0.4 * 5))
  })

  it("lets no worker go for a short stall – only when the system keeps stalling", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    // (small heaps: the workers hold less than their least budgets, 3 × 128 MB)
    const ws = [0, 1, 2].map((id) =>
      worker(id, { heapMb: 80, liveMb: 60, needMb: 50, unit: "query" }),
    )
    let psi = 0
    const at = (t: number, share: number) => {
      psi += share * 250_000
      return {
        ...input(t, 600, ws),
        sample: { availMb: 600, ownMb: 600, limitMb: 1024, ageMs: 0, psiSomeUs: psi },
      }
    }
    hold(g, 0, 5, (t) => at(t, 0))
    // a second in which some task stalled half of the time (a system that reclaims memory):
    // nothing
    let retired = 0
    for (let t = 5250; t <= 6000; t += 250) retired += g.step(at(t, 0.5)).retire.length
    expect(g.state!.stalled).toBeCloseTo(0.5, 1)
    expect(g.state!.pressureMb).toBe(0)
    for (let t = 6250; t <= 26_000; t += 250) retired += g.step(at(t, 0)).retire.length
    expect(retired).toBe(0)
    // 40% of the time, for seconds: the pool is capped at what the workers have to have, and
    // workers retire once half a worker no longer fits
    for (let t = 26_250; t <= 28_250; t += 250) retired += g.step(at(t, 0.4)).retire.length
    expect(g.state!.pressureMb).toBeGreaterThan(0)
    expect(g.state!.poolMb).toBeGreaterThan(0.75 * 3 * MIN_BUDGET)
    expect(retired).toBe(0)
    for (let t = 28_500; t <= 31_000; t += 250) retired += g.step(at(t, 0.4)).retire.length
    expect(retired).toBeGreaterThan(0)
  })

  it("starts no worker while macOS says that memory is tight – and lets none go for it", () => {
    // (two workers that hold caches: 1000 MB of heap each, of which they need 200)
    const ws = [0, 1].map((id) => worker(id, { heapMb: 1000, liveMb: 200, unit: "query" }))
    const at = (pressureLevel: "normal" | "warn" | "critical") => (t: number) => ({
      ...input(t, 6000, ws),
      sample: { availMb: 6000, ownMb: 2000, limitMb: 16384, ageMs: 0, pressureLevel },
    })
    /** workers started after a minute of "warn" (it lasts for as long as memory is tight) */
    const startedWhen = (next: "normal" | "critical") => {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 5, needMb: 512 })
      let started = 0
      let retired = 0
      for (let t = 0; t <= 60_000; t += 250) {
        const d = g.step(at("warn")(t))
        started += d.spawn
        retired += d.retire.length
      }
      expect(started).toBe(0)
      expect(retired).toBe(0)
      expect(g.state!.pressureMb).toBe(0)
      expect(g.state!.stalled).toBe(0)
      return hold(g, 60_250, 5, at(next)).spawn
    }
    // … it is normal again: the seats that are free are taken
    expect(startedWhen("normal")).toBe(3)
    // … it gets worse ("critical" caps the pool at what the workers hold, where a seat would fit
    // beside what they need – and takes that from them): none starts into that either
    expect(startedWhen("critical")).toBe(0)
  })

  it("keeps the margin it assumes while the bundles are built", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 1, needMb: 512 })
    const ws = [worker(0, { unit: "query" })]
    // (the bundler's process is sure to take memory: as much as the floor stays on top of it)
    hold(g, 0, 30, (t) => input(t, 12000, ws, { bundlesReady: false }))
    expect(g.state!.marginMb).toBe(512)
    // built: what watching the machine for that long leaves of it (half of it after every 10 s)
    g.step(input(30_250, 12000, ws))
    expect(g.state!.marginMb).toBeGreaterThan(60)
    expect(g.state!.marginMb).toBeLessThan(66)
  })

  it("measures what a worker takes beside its heap when workers are added – within bounds", () => {
    // one worker runs (300 MB of heap), two more start and are ready a second later; meanwhile
    // the main thread's memory changes by `main` MB – which is in the sample, too
    const measured = (main: number) => {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
      const own = (t: number, ownMb: number, ws: WorkerView[]) => ({
        ...input(t, 6000, ws),
        sample: { availMb: 6000, ownMb, limitMb: 16384, ageMs: 0 },
      })
      const one = [worker(0, { unit: "query" })]
      g.step(own(0, 2000, one))
      const starting = [1, 2].map((id) => worker(id, { starting: true, heapMb: 0, liveMb: 0 }))
      hold(g, 250, 0.75, (t) => own(t, 2000, [...one, ...starting]))
      const three = [0, 1, 2].map((id) => worker(id, { unit: "query" }))
      // (each of the two: 300 MB of heap and 100 MB beside it)
      hold(g, 1250, 5, (t) => own(t, 2000 + 2 * 400 + main, three))
      return g.state!.overheadMb
    }
    // (half of the sample, half of what was assumed: 64 MB)
    expect(measured(0)).toBe(82)
    // the main thread gave 1 GB back, or took 4 GB: no less than 32 MB, no more than 256 MB
    expect(measured(-1000)).toBe(48)
    expect(measured(4000)).toBe(160)
  })

  it("starts a later run of the workers anew, with what it learned", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const own = (t: number, ownMb: number, ws: WorkerView[]) => ({
      ...input(t, 6000, ws),
      sample: { availMb: 6000, ownMb, limitMb: 16384, ageMs: 0 },
    })
    // the first run: one worker, which told what it needs
    for (let t = 0; t <= 5000; t += 250)
      g.step(own(t, 2000, [worker(0, { needMb: 100, unit: "query" })]))
    // the second one starts 15 s later with three (seats by that need: 128 + 64 MB, where three
    // of the 704 MB assumed at first would not fit) – the main thread grew by 600 MB meanwhile
    expect(g.initialCount({ availMb: 1500, ownMb: 2600, limitMb: 16384, ageMs: 0 })).toBe(3)
    const three = [0, 1, 2].map((id) => worker(id, { unit: "query" }))
    g.step(own(20_000, 3200, three))
    // (the time between the runs is no late tick)
    expect(g.state!.reactS).toBe(0.5)
    hold(g, 20_250, 5, (t) => own(t, 3200, three))
    // (… and the main thread's growth is not what the two workers more take beside their heaps)
    expect(g.state!.overheadMb).toBe(64)
  })

  it("puts no cap of an earlier run on the next one's workers", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    const ws = [0, 1, 2].map((id) =>
      worker(id, { heapMb: 80, liveMb: 60, needMb: 50, unit: "query" }),
    )
    let psi = 0
    const at = (t: number, share: number) => {
      psi += share * 250_000
      return {
        ...input(t, 600, ws),
        sample: { availMb: 600, ownMb: 600, limitMb: 1024, ageMs: 0, psiSomeUs: psi },
      }
    }
    // the first run ends while the system keeps stalling for memory: the pool is capped
    hold(g, 0, 5, (t) => at(t, 0))
    for (let t = 5250; t <= 10_000; t += 250) g.step(at(t, 0.4))
    expect(g.state!.pressureMb).toBeGreaterThan(0)
    // the next one starts a second later: a stall that passes is no lasting one, also with the
    // earlier run's just behind it
    g.initialCount({ availMb: 600, ownMb: 600, limitMb: 1024, ageMs: 0 })
    g.step(at(11_000, 0))
    expect(g.state!.pressureMb).toBe(0)
    g.step(at(11_250, 1))
    g.step(at(11_500, 0))
    expect(g.state!.pressureMb).toBe(0)
    // (when it keeps stalling again, this run's workers get a cap of their own)
    for (let t = 11_750; t <= 14_500; t += 250) g.step(at(t, 0.4))
    expect(g.state!.pressureMb).toBeGreaterThan(0)
  })

  it("remembers what other processes took, for a while – but never keeps more than half for them", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 1, needMb: 512 })
    const ws = [worker(0, { unit: "query" })]
    hold(g, 0, 2, (t) => input(t, 12000, ws))
    expect(g.state!.marginMb).toBeLessThanOrEqual(512)
    // others take 1.5 GB within a second: that much is left free on top of the floor – for as long
    // as the workers take to answer, then half of it after every 10 s
    g.step(input(2250, 10500, ws))
    expect(g.state!.marginMb).toBe(1500)
    hold(g, 2500, 12, (t) => input(t, 10500, ws))
    expect(g.state!.marginMb).toBeGreaterThan(700)
    expect(g.state!.marginMb).toBeLessThan(800)
    // a step that leaves little: half of what the workers could have is theirs
    g.step(input(15_000, 1500, ws))
    expect(g.state!.freeTargetMb).toBe(512 + (1500 + 300 - 512) / 2)
  })

  it("admits a replacement for a worker that ran out of memory only when a seat is free", () => {
    const admits = (availMb: number, ws: WorkerView[]) => {
      const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
      g.step(input(0, availMb, ws))
      return g.admitRespawn(input(100, availMb, ws))
    }
    // (a seat by the prior: 1.25 × 512, and 64 MB beside the heap – next to what the worker needs)
    expect(admits(8000, [worker(0)])).toBe(true)
    expect(admits(1300, [worker(0)])).toBe(false)
    expect(admits(300, [worker(0)])).toBe(false)
    // (no worker left: one starts when its seat is free beyond the floor)
    expect(admits(1300, [])).toBe(true)
    expect(admits(900, [])).toBe(false)
    // the replacement, under the same id, is followed anew – also when the worker it replaces
    // never got ready: a start takes the 2 s the replacement took, not the 6 s of both
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 2, needMb: 512 })
    const first = worker(0, { unit: "query" })
    const starting = worker(1, { starting: true, heapMb: 0, liveMb: 0 })
    hold(g, 0, 4, (t) => input(t, 8000, [first, starting]))
    expect(g.admitRespawn(input(4100, 8000, [first]))).toBe(true)
    hold(g, 4250, 1.75, (t) => input(t, 8000, [first, starting]))
    g.step(input(6250, 8000, [first, worker(1, { unit: "query" })]))
    expect(g.state!.startS).toBe(2.25)
  })

  it("learns what a worker's heap has to hold, for the next build", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 3, needMb: 512 })
    expect(g.learnedNeedMb).toBeUndefined()
    // (not known: the live heap, without the results held for rendering)
    hold(g, 0, 5, (t) => input(t, 9000, [worker(0, { liveMb: 240, bufferedMb: 40 })]))
    expect(g.learnedNeedMb).toBe(200)
    expect(g.state?.needMb).toBe(200)
    // what a worker tells counts, the most of all workers
    hold(g, 5250, 3, (t) =>
      input(t, 9000, [
        worker(0, { liveMb: 900, needMb: 150 }),
        worker(1, { liveMb: 900, needMb: 180 }),
      ]),
    )
    expect(g.learnedNeedMb).toBe(180)
    // worker 1 is gone (stopped, retired) and a worker that starts later takes its id: what the
    // one before it needed still counts
    const kept = worker(0, { liveMb: 900, needMb: 150 })
    for (let t = 8000; t <= 9000; t += 250) g.step(input(t, 9000, [kept]))
    for (let t = 9250; t <= 15_000; t += 250)
      g.step(input(t, 9000, [kept, worker(1, { liveMb: 900, needMb: 120 })]))
    expect(g.learnedNeedMb).toBe(180)
    // a later run of the workers (the pages that read SitePage nodes: few, with small heaps) takes
    // their ids again – what the workers of the first run needed stays the most
    g.initialCount({ availMb: 9000, ownMb: 2000, limitMb: 16384, ageMs: 0 })
    expect(g.learnedNeedMb).toBe(180)
    hold(g, 20_000, 5, (t) =>
      input(t, 9000, [worker(0, { liveMb: 900, needMb: 60 }), worker(1, { liveMb: 120 })]),
    )
    expect(g.state?.needMb).toBe(60)
    expect(g.learnedNeedMb).toBe(180)
    // (… and a run that needed more counts)
    g.initialCount({ availMb: 9000, ownMb: 2000, limitMb: 16384, ageMs: 0 })
    hold(g, 40_000, 5, (t) => input(t, 9000, [worker(0, { liveMb: 900, needMb: 210 })]))
    expect(g.learnedNeedMb).toBe(210)
  })

  it("tells what its workers told apart from the heaps of those that never did", () => {
    const g = createMemoryGovernor({ runtime: "node", maxWorkers: 2, needMb: 512 })
    expect(g.toldNeedMb).toBeUndefined()
    // no worker had to drop its caches: their live heaps are upper bounds
    hold(g, 0, 5, (t) => input(t, 9000, [worker(0, { liveMb: 1500 }), worker(1, { liveMb: 900 })]))
    expect([g.learnedNeedMb, g.toldNeedMb]).toEqual([1500, undefined])
    // one tells: the most of all is still the other's heap
    hold(g, 5250, 3, (t) =>
      input(t, 9000, [worker(0, { liveMb: 1500 }), worker(1, { liveMb: 900, needMb: 150 })]),
    )
    expect([g.learnedNeedMb, g.toldNeedMb]).toEqual([1500, 150])
    // (a worker that tells later replaces its own bound)
    hold(g, 8500, 3, (t) =>
      input(t, 9000, [
        worker(0, { liveMb: 1500, needMb: 180 }),
        worker(1, { liveMb: 900, needMb: 150 }),
      ]),
    )
    expect([g.learnedNeedMb, g.toldNeedMb]).toEqual([180, 180])
    // a later run whose worker never tells: what the earlier ones told stays
    g.initialCount({ availMb: 9000, ownMb: 2000, limitMb: 16384, ageMs: 0 })
    hold(g, 30_000, 5, (t) => input(t, 9000, [worker(0, { liveMb: 700 })]))
    expect([g.learnedNeedMb, g.toldNeedMb]).toEqual([700, 180])
  })
})

// ---- a model of a machine shared with other processes ---------------------------------------------

interface PlantWorker {
  id: number
  startsAt: number
  stopsAt?: number
  budget: number
  retiring: boolean
  /** its heap in use, the most it was since it last dropped its caches, what it told it needs */
  heap: number
  paid: number
  told: number
}

interface PlantOptions {
  limit: number
  /** what the other processes use (MB) at t (s) */
  others: (t: number) => number
  seconds: number
  maxWorkers?: number
  runtime?: "node" | "bun"
  pages?: number
  /** what a worker's heap has to hold (MB) at t (s): 250 */
  need?: (t: number) => number
  /** the prior: what the site's workers needed in the last build (512) */
  prior?: number
  /** the main thread (MB): 700 */
  main?: number
  reclaimable?: number
  reclaimBelow?: number
  thrash?: boolean
  psi?: (t: number) => number
}

/** what a worker takes beside its heap (MB), and how long it takes to start (s) */
const BESIDE = 120
const STARTS_IN = 1.5

/**
 * Simulates a build on a machine of `limit` MB whose other processes use `others(t)` MB. Workers
 * start in 1.5 s; their heaps hold what they need and fill up with caches (400 MB/s) while they
 * work; at the end of a batch (every 0.5 s) a heap at 85% of its budget drops its caches – back to
 * what it needs, which it tells from then on. A heap gives memory back only then: a worker takes
 * the most its heap was since, plus 120 MB beside it. `reclaimable`: memory of the others the OS
 * frees once less than `reclaimBelow` MB is free (2% stalled); `thrash`: below it with nothing left
 * to free, 40% of the time stalled; `psi(t)`: stalls of the others' making. Returns what happened.
 */
function simulate(options: PlantOptions) {
  const runtime = options.runtime ?? "node"
  const need = options.need ?? (() => 250)
  const g = createMemoryGovernor({
    runtime,
    maxWorkers: options.maxWorkers ?? 5,
    needMb: options.prior ?? 512,
  })
  const main = options.main ?? 700
  const memory = (w: PlantWorker, t: number) =>
    (w.paid + BESIDE) * Math.min(1, Math.max(0.2, (t - w.startsAt) / STARTS_IN))
  const own = (ws: PlantWorker[], t: number) => main + ws.reduce((n, w) => n + memory(w, t), 0)
  let reclaimed = 0
  let psi = 0
  const avail = (t: number, ws: PlantWorker[]) =>
    options.limit - (options.others(t) - reclaimed) - own(ws, t)
  let pending = options.pages ?? 1e9
  let ws: PlantWorker[] = []
  let nextId = 0
  const sample = (t: number): GovernorSample => ({
    availMb: Math.max(0, avail(t, ws)),
    ownMb: own(ws, t),
    limitMb: options.limit,
    ageMs: 0,
    psiSomeUs: psi,
  })
  const start = (t: number, budget: number) => {
    const heap = Math.min(150, need(t))
    ws.push({ id: nextId++, startsAt: t, budget, retiring: false, heap, paid: heap, told: 0 })
  }
  const n0 = g.initialCount(sample(0))
  // (at least one, as the pool starts)
  for (let i = 0; i < Math.max(1, n0); i++) start(0, 3600)
  const counts: number[] = []
  let minAvail = Infinity
  let oom = 0
  let sheds = 0
  let retires = 0
  let spawns = 0
  let releases = 0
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
    for (const w of ws) {
      if (t < w.startsAt + STARTS_IN) continue
      if (w.retiring) {
        w.stopsAt ??= t + 0.5
        continue
      }
      // (caches fill the heap up to its budget; what it needs it holds in any case)
      w.heap = Math.max(need(t), Math.min(w.heap + 0.25 * 400, Math.max(w.heap, w.budget)))
      if (ms % 500 === 0 && w.heap >= 0.85 * w.budget) {
        w.heap = need(t)
        w.paid = w.heap
        w.told = w.heap
        releases++
      }
      w.paid = Math.max(w.paid, w.heap)
      pending = Math.max(0, pending - 0.25 * 300)
    }
    ws = ws.filter((w) => w.stopsAt === undefined || t < w.stopsAt)
    const a = avail(t, ws)
    minAvail = Math.min(minAvail, a)
    if (a < 0) oom++
    const views: WorkerView[] = ws.map((w) => ({
      id: w.id,
      starting: t < w.startsAt + STARTS_IN,
      retiring: w.retiring,
      heapMb: t < w.startsAt + STARTS_IN ? 0 : w.heap,
      liveMb: t < w.startsAt + STARTS_IN ? 0 : w.heap,
      paidMb: t < w.startsAt + STARTS_IN ? 0 : w.paid,
      needMb: w.told,
      bufferedMb: 0,
      budgetMb: w.budget,
      capMb: 3600,
      unit: "query",
      finalAttempt: false,
    }))
    const d = g.step({
      t: ms,
      sample: sample(t),
      pending,
      queriedPerSec: 300 * ws.filter((w) => t >= w.startsAt + STARTS_IN).length,
      bundlesReady: true,
      workers: views,
    })
    decisions.push(d)
    for (const w of ws) w.budget = d.budgets.get(w.id) ?? w.budget
    for (const { id } of d.shed) {
      ws = ws.filter((w) => w.id !== id)
      sheds++
    }
    for (const id of d.retire) {
      const w = ws.find((x) => x.id === id)
      if (w) w.retiring = true
      retires++
    }
    for (let k = 0; k < d.spawn; k++) {
      start(t, d.spawnBudgetMb)
      spawns++
    }
    counts.push(ws.filter((w) => !w.retiring).length)
  }
  return {
    g,
    counts,
    minAvail,
    oom,
    sheds,
    retires,
    spawns,
    releases,
    n0,
    decisions,
    reclaimed,
    stalled,
    /** the first second with `n` workers */
    reached: (n: number) => counts.findIndex((c) => c >= n) / 4,
    /** workers at second `t` */
    at: (t: number) => counts[Math.round(t * 4)]!,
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

describe("memory governor on a model of a machine shared with other processes", () => {
  for (const runtime of ["node", "bun"] as const)
    it(`keeps its workers on a quiet machine, and its heaps don't squeeze themselves (${runtime})`, () => {
      const r = simulate({ limit: 30000, others: () => 20000, seconds: 300, runtime })
      expect(r.n0).toBe(5)
      expect(r.oom).toBe(0)
      expect(r.sheds + r.retires).toBe(0)
      expect(r.counts.at(-1)).toBe(5)
      // (the heaps fill their budgets and what is left free stays free: never short of memory)
      expect(r.decisions.filter((d) => d.zone === "red")).toHaveLength(0)
      // … and it uses the memory: all but what is left free (2 GB at first, less when it is quiet)
      expect(r.minAvail).toBeLessThan(2100)
      expect(r.minAvail).toBeGreaterThan(memoryFloorMb(30000))
    })

  it("uses every core of a small container once it knows how little a worker needs", () => {
    // 2 GB, the workers' heaps hold 100 MB: one worker by the prior, three a moment later
    const r = simulate({
      limit: 2048,
      others: () => 0,
      main: 350,
      need: () => 100,
      maxWorkers: 3,
      seconds: 60,
    })
    expect(r.n0).toBe(1)
    expect(r.reached(3)).toBeLessThan(7)
    expect(r.counts.at(-1)).toBe(3)
    expect(r.oom + r.sheds + r.retires).toBe(0)
    // … from the start in the next build, which knows
    expect(r.g.learnedNeedMb).toBe(100)
    const next = simulate({
      limit: 2048,
      others: () => 0,
      main: 350,
      need: () => 100,
      prior: r.g.learnedNeedMb,
      maxWorkers: 3,
      seconds: 60,
    })
    expect(next.n0).toBe(3)
    expect(next.oom + next.sheds + next.retires + next.spawns).toBe(0)
  })

  it("fits two workers into a 1 GB container, and no more than fit", () => {
    const r = simulate({
      limit: 1024,
      others: () => 0,
      main: 350,
      need: () => 100,
      maxWorkers: 4,
      seconds: 120,
    })
    expect(r.oom).toBe(0)
    expect(r.sheds).toBe(0)
    // (the second one once the machine turned out to be quiet: within half a minute)
    expect(r.reached(2)).toBeLessThan(30)
    expect(r.counts.at(-1)).toBe(2)
    expect(r.minAvail).toBeGreaterThan(memoryFloorMb(1024))
    // (no starting and stopping all along)
    expect(r.spawns).toBe(1)
    expect(r.retires).toBe(0)
  })

  it("runs as many workers as their needs allow when they need a lot", () => {
    // 16 GB with 9 GB free, the workers' heaps hold 1.5 GB each: 3 fit (their heaps, what is beside
    // them and what is left free), not 5
    const r = simulate({
      limit: 16384,
      others: () => 6700,
      need: () => 1500,
      prior: 1500,
      seconds: 300,
    })
    expect(r.oom + r.sheds).toBe(0)
    expect(Math.max(...r.counts)).toBeLessThanOrEqual(4)
    expect(r.counts.at(-1)).toBeGreaterThanOrEqual(3)
    expect(r.spawns + r.retires).toBeLessThanOrEqual(2)
  })

  it("retires workers when their needs grow beyond what there is – no worker is stopped", () => {
    // what a worker's heap holds grows from 250 MB to 2 GB within 40 s (e.g. large nodes read late)
    const need = (t: number) => 250 + Math.max(0, Math.min(1750, (t - 20) * 44))
    const r = simulate({ limit: 16384, others: () => 8500, need, seconds: 300 })
    expect(r.n0).toBe(5)
    expect(r.oom).toBe(0)
    expect(r.sheds).toBe(0)
    expect(r.retires).toBeGreaterThanOrEqual(2)
    expect(r.counts.at(-1)).toBeLessThanOrEqual(3)
    expect(r.counts.at(-1)).toBeGreaterThanOrEqual(2)
  })

  for (const runtime of ["node", "bun"] as const) {
    it(`survives other processes taking 5 GB at 2 GB/s (${runtime})`, () => {
      const others = (t: number) => 20000 + Math.max(0, Math.min(5000, (t - 30) * 2000))
      const r = simulate({ limit: 30000, others, seconds: 120, runtime })
      expect(r.oom).toBe(0)
      expect(r.minAvail).toBeGreaterThan(0)
      expect(r.counts.at(-1)).toBeGreaterThanOrEqual(1)
    })

    it(`survives a sudden 3 GB step (${runtime})`, () => {
      const others = (t: number) => (t >= 30 ? 23000 : 20000)
      const r = simulate({ limit: 30000, others, seconds: 90, runtime })
      // (a step within one tick can't be anticipated: memory stays positive)
      expect(r.oom).toBe(0)
      // … and the build goes on with what is left
      expect(r.counts.at(-1)).toBeGreaterThanOrEqual(3)
    })
  }

  it("adds workers when other processes free memory", () => {
    const others = (t: number) => (t < 20 ? 27300 : 16500)
    const r = simulate({ limit: 30000, others, seconds: 120 })
    expect(r.n0).toBeLessThan(5)
    // (within seconds of the memory freeing up)
    expect(r.reached(5)).toBeGreaterThan(20)
    expect(r.reached(5)).toBeLessThan(30)
    expect(r.oom + r.sheds).toBe(0)
  })

  it("adds a worker when only caches are in the way", () => {
    // 2 workers fit by the prior; their caches fill what there is – a probe tells that they need
    // 250 MB, and a third and a fourth start
    const r = simulate({ limit: 16384, others: () => 13000, seconds: 120, maxWorkers: 4 })
    expect(r.n0).toBe(2)
    expect(r.counts.at(-1)).toBe(4)
    expect(r.oom + r.sheds + r.retires).toBe(0)
  })

  it("doesn't follow noise", () => {
    const walk = randomWalk(42, 400)
    const r = simulate({ limit: 30000, others: (t) => 20000 + walk(t), seconds: 300 })
    expect(r.oom).toBe(0)
    expect(r.sheds + r.retires + r.spawns).toBe(0)
  })

  it("backs off from memory that comes and goes", () => {
    // others take 3 GB and give them back, every 15 s for 10 minutes (at 1 GB/s)
    const others = (t: number) =>
      24800 + 1000 * Math.max(0, Math.min(3, t % 30 < 15 ? (t % 30) - 12 : 30 - (t % 30)))
    const r = simulate({ limit: 30000, others, seconds: 600, need: () => 700, prior: 700 })
    expect(r.oom).toBe(0)
    // (it would follow every change: 40 starts – but it remembers what the others took, and each
    // start that is undone doubles the patience)
    expect(r.spawns).toBeLessThanOrEqual(4)
    expect(r.sheds).toBeLessThanOrEqual(6)
  })

  it("takes the memory the OS frees only once the build asks for it", () => {
    // (2.2 GB free of 16 GB; the OS frees up to 4 GB of the others' once less than 1.3 GB is free)
    const r = simulate({
      limit: 16384,
      others: () => 13400,
      reclaimable: 4000,
      reclaimBelow: 1300,
      seconds: 120,
    })
    expect(r.n0).toBe(1)
    expect(r.reclaimed).toBeGreaterThan(0)
    expect(r.at(40)).toBeGreaterThanOrEqual(3)
    expect(r.counts.at(-1)).toBeGreaterThanOrEqual(3)
    expect(r.oom).toBe(0)
    expect(r.sheds + r.retires).toBe(0)
  })

  it("backs off when taking more makes the system slow down", () => {
    // (nothing to free: below 1.3 GB free the system thrashes)
    const r = simulate({
      limit: 16384,
      others: () => 12600,
      reclaimBelow: 1300,
      thrash: true,
      seconds: 300,
    })
    expect(r.oom).toBe(0)
    expect(r.sheds).toBe(0)
    // (it doesn't keep at it: a share of the time, not all of it)
    expect(r.stalled / 4).toBeLessThan(60)
  })

  it("gives way to a system that slows down for memory, and comes back after", () => {
    // others thrash from 60 s to 90 s
    const r = simulate({
      limit: 30000,
      others: () => 20000,
      psi: (t) => (t >= 60 && t < 90 ? 0.4 : 0),
      seconds: 240,
    })
    expect(r.at(59)).toBe(5)
    expect(r.at(89)).toBe(1)
    expect(r.counts.at(-1)).toBe(5)
    expect(r.oom + r.sheds).toBe(0)
  })

  it("lets workers retire, and stops none, when others take memory slowly", () => {
    // others take 6.5 GB at 100 MB/s: budgets go down to what the workers need, then workers retire
    // in time – the last one stays, and a worker starts again as soon as one fits
    const others = (t: number) => 8000 + Math.max(0, Math.min(6500, (t - 30) * 100))
    const r = simulate({ limit: 16384, others, seconds: 150 })
    expect(r.n0).toBe(5)
    expect(r.oom + r.sheds).toBe(0)
    expect(r.retires).toBeGreaterThanOrEqual(3)
    expect(r.counts.at(-1)).toBeGreaterThanOrEqual(1)
  })

  it("gives way down to one worker when others take almost everything", () => {
    const others = (t: number) => 20000 + Math.max(0, Math.min(8200, (t - 30) * 500))
    const r = simulate({ limit: 30000, others, seconds: 120 })
    expect(r.oom).toBe(0)
    expect(r.counts.at(-1)).toBe(1)
  })

  it("works the same on a 256 GB server: nothing is tuned to a size", () => {
    const r = simulate({ limit: 262144, others: () => 100000, maxWorkers: 32, seconds: 120 })
    expect(r.n0).toBe(32)
    expect(r.oom + r.sheds + r.retires).toBe(0)
    // another build takes 150 GB within 15 s
    const busy = simulate({
      limit: 262144,
      others: (t) => 100000 + Math.max(0, Math.min(150000, (t - 30) * 10000)),
      maxWorkers: 32,
      seconds: 120,
    })
    expect(busy.oom).toBe(0)
    expect(busy.minAvail).toBeGreaterThan(0)
    expect(busy.counts.at(-1)).toBeGreaterThanOrEqual(8)
  })
})
