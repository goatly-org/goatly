import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  createAdaptivePool,
  readWorkerNeed,
  WORKER_NEED_FILE,
  writeWorkerNeed,
} from "../src/node/build/query-workers"
import type { GovernorInput, WorkerView } from "../src/node/build/memory-governor"
import { planQueryWorkers } from "../src/node/utils/memory"

describe("what the site's query workers needed (worker-need.json)", () => {
  const dirs: string[] = []
  const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-worker-need-"))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it("is kept for the next build", () => {
    const dir = tmp()
    expect(readWorkerNeed(dir)).toBeUndefined()
    writeWorkerNeed(dir, 383.4)
    expect(JSON.parse(fs.readFileSync(path.join(dir, WORKER_NEED_FILE), "utf8"))).toEqual({
      version: 2,
      needMb: 383,
    })
    expect(readWorkerNeed(dir)).toBe(383)
  })

  it("reads the file of an earlier version, which held a budget: 1.25 × the need", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    fs.writeFileSync(file, JSON.stringify({ needMb: 640 }))
    expect(readWorkerNeed(dir)).toBe(512)
    // (the least budget then, 256 MB: a need whose seat is no larger – 1.25 × 204 ≤ 256)
    fs.writeFileSync(file, JSON.stringify({ needMb: 256 }))
    expect(readWorkerNeed(dir)).toBe(204)
    // a version it does not know tells nothing
    fs.writeFileSync(file, JSON.stringify({ version: 3, needMb: 640 }))
    expect(readWorkerNeed(dir)).toBeUndefined()
  })

  it("ignores a broken file and trusts no value above 4 GB", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    fs.writeFileSync(file, "{")
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: "big" }))
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: 0 }))
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: 100 }))
    expect(readWorkerNeed(dir)).toBe(100)
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: 99999 }))
    expect(readWorkerNeed(dir)).toBe(4096)
  })

  it("keeps what the workers told beside the most of all", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    writeWorkerNeed(dir, 1500.2, 600.4)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      version: 2,
      needMb: 1500,
      toldMb: 600,
    })
    expect(readWorkerNeed(dir)).toBe(1500)
    // a build whose workers had memory to spare and told nothing: what was told stays – their
    // heaps with the caches in them are no measurement to replace it
    writeWorkerNeed(dir, 1700)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      version: 2,
      needMb: 1700,
      toldMb: 600,
    })
    // … unless these heaps held less
    writeWorkerNeed(dir, 450.3)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      version: 2,
      needMb: 450,
      toldMb: 450,
    })
    // told again: that
    writeWorkerNeed(dir, 900, 800)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      version: 2,
      needMb: 900,
      toldMb: 800,
    })
    // (nothing told in any build: left out – also after a file that tells nothing valid)
    for (const earlier of [
      { needMb: 1875 },
      { version: 3, needMb: 9, toldMb: 9 },
      { version: 2 },
    ]) {
      fs.writeFileSync(file, JSON.stringify(earlier))
      writeWorkerNeed(dir, 1500)
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ version: 2, needMb: 1500 })
    }
  })

  it("all workers or none: a need no worker told counts for no more than a first build's", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    /** as the prior of a build that adds workers as it goes, and of one that starts all or none */
    const read = (content: object) => {
      fs.writeFileSync(file, JSON.stringify(content))
      return [readWorkerNeed(dir), readWorkerNeed(dir, true)]
    }
    // live heaps with their caches (no worker told): an upper bound
    expect(read({ version: 2, needMb: 1500 })).toEqual([1500, 512])
    expect(read({ version: 2, needMb: 300 })).toEqual([300, 300])
    // what the workers told is what they need
    expect(read({ version: 2, needMb: 1500, toldMb: 1500 })).toEqual([1500, 1500])
    expect(read({ version: 2, needMb: 1500, toldMb: 600 })).toEqual([1500, 600])
    expect(read({ version: 2, needMb: 1500, toldMb: 60 })).toEqual([1500, 512])
    expect(read({ version: 2, needMb: 99999, toldMb: 99999 })).toEqual([4096, 4096])
    // (not a number: no worker told)
    expect(read({ version: 2, needMb: 1500, toldMb: "600" })).toEqual([1500, 512])
    expect(read({ version: 2, needMb: 1500, toldMb: null })).toEqual([1500, 512])
    // (the file of an earlier version: a budget by a live heap)
    expect(read({ needMb: 1875 })).toEqual([1500, 512])
  })
})

describe("the adaptive pool of a build", () => {
  const dirs: string[] = []
  const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-adaptive-pool-"))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })
  const inputs = {
    runtime: "node" as const,
    env: {},
    execArgv: [],
    nodeDefaultMb: 2096,
    mainMb: 10303,
    heapUsedMb: 1100,
    sharedDatastore: true,
    pages: 30000,
  }

  it("plans the heaps of its workers by the memory that is free when they start", () => {
    // planned with the garbage of sourcing in use: a share of 894 MB each, V8's young generation
    const plan = planQueryWorkers({ ...inputs, wanted: 3, availableMb: 4600 })
    expect(plan.heap.youngMb).toBeUndefined()
    expect(plan.heap.budgetMb).toBe(894)
    // (7.5 GB, less what this process uses: a share between 1 and 2 GB)
    const env = { GOATLY_TEST_MEMORY: "7500" }
    const asked: [starting: number, pages: number | undefined][] = []
    const pool = createAdaptivePool(3, plan, env, undefined, (availableMb, starting, pages) => {
      asked.push([starting, pages])
      return planQueryWorkers({
        ...inputs,
        wanted: 3,
        availableMb,
        starting,
        pages: pages ?? inputs.pages,
      }).heap
    })
    try {
      const start = pool.startPlan()
      expect(start.count).toBe(3)
      expect(start.heap.youngMb).toBe(96)
      expect(start.heap.limitMb).toBe(2096)
      expect(start.heap.budgetMb).toBeGreaterThan(1024)
      // a second run, of 3,000 pages: 1,000 for each worker – V8's young generation
      expect(pool.startPlan(1, 3000).heap.youngMb).toBeUndefined()
      // (for the workers that start, and the pages of the run)
      expect(asked.slice(-2)).toEqual([
        [3, undefined],
        [3, 3000],
      ])
    } finally {
      pool.close()
    }
    // (without it: the plan's)
    const kept = createAdaptivePool(3, plan, env)
    try {
      expect(kept.startPlan().heap).toBe(plan.heap)
    } finally {
      kept.close()
    }
  })

  it("both workers or none: kept from starting by what workers told, not by their heaps", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    /** the pool of a build on 2 CPUs in `memoryMb`, with the need the last build saved */
    const pool = (memoryMb = 4096) =>
      createAdaptivePool(
        2,
        planQueryWorkers({
          ...inputs,
          wanted: 2,
          heapUsedMb: 100,
          learnedNeedMb: readWorkerNeed(dir, true),
          availableMb: memoryMb,
        }),
        { GOATLY_TEST_MEMORY: `0:${memoryMb}` },
        dir,
      )
    const worker = (id: number, needMb?: number): WorkerView => ({
      id,
      starting: false,
      heapMb: 1600,
      liveMb: 1500,
      bufferedMb: 0,
      needMb,
      budgetMb: 3000,
      capMb: 3600,
      unit: "query",
      retiring: false,
      finalAttempt: false,
    })
    /** 5 s of a run with these workers, with memory to spare */
    const run = (p: ReturnType<typeof pool>, workers: WorkerView[]) => {
      for (let t = 0; t <= 5000; t += 250) {
        const input: GovernorInput = {
          t,
          sample: { availMb: 9000, ownMb: 3500, limitMb: 16384, ageMs: 0 },
          pending: 10_000,
          queriedPerSec: 1000,
          bundlesReady: true,
          workers,
        }
        p.pool.governor.step(input)
      }
    }
    // a first build: both start; their heaps hold 1.5 GB with the caches no one had to drop
    const first = pool()
    expect(first.initialCount).toBe(2)
    run(first, [worker(0), worker(1)])
    first.close()
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ version: 2, needMb: 1500 })
    // the next one in 4 GB: two seats of that size don't fit – but no worker told it needs them
    const second = pool()
    expect(second.initialCount).toBe(2)
    run(second, [worker(0, 1400), worker(1)])
    second.close()
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      version: 2,
      needMb: 1500,
      toldMb: 1400,
    })
    // now one did: the main thread builds, and the file stays
    const third = pool()
    expect(third.initialCount).toBe(1)
    third.close()
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      version: 2,
      needMb: 1500,
      toldMb: 1400,
    })
    // with twice the memory both start, and with room for their caches they tell nothing: what
    // a worker told stays beside their heaps
    const roomy = pool(8192)
    expect(roomy.initialCount).toBe(2)
    run(roomy, [worker(0), worker(1)])
    roomy.close()
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      version: 2,
      needMb: 1500,
      toldMb: 1400,
    })
    // … so back in 4 GB the main thread builds: not both workers again, as a first build would
    const back = pool()
    expect(back.initialCount).toBe(1)
    back.close()
  })
})
