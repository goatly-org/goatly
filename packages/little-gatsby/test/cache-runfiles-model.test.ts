import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type CacheModule = typeof import("../src/node/cache")

/** a deterministic PRNG (mulberry32) */
function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const NAMES = ["a", "b", "worker"]
const KEYS = Array.from({ length: 8 }, (_, i) => `k${i}`)
const DELETED = Symbol("deleted")

/** the writes of a run that is not committed: applied over the committed state in order */
class Overlay {
  writes = new Map<string, unknown>()
  resets = new Set<string>()
  set(name: string, key: string, value: unknown) {
    this.writes.set(`${name}\0${key}`, value)
  }
  reset(name: string) {
    for (const id of this.writes.keys()) if (id.startsWith(`${name}\0`)) this.writes.delete(id)
    this.resets.add(name)
  }
  applyTo(state: Map<string, unknown>) {
    for (const id of state.keys()) if (this.resets.has(id.split("\0")[0]!)) state.delete(id)
    for (const [id, value] of this.writes)
      if (value === DELETED) state.delete(id)
      else state.set(id, value)
  }
  /** the entries the run's file holds (rows and resets) */
  get entries() {
    return this.writes.size + this.resets.size
  }
}

/**
 * The partitioned plugin cache against a model (a Map): random set/del/reset by the main thread and
 * a query worker, across runs that commit, runs that are discarded (a process killed before it
 * committed), merges with small thresholds, and processes that start again.
 */
describe("partitioned plugin cache: randomized model", () => {
  let dir: string
  let modules: CacheModule[]
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-model-"))
    modules = []
  })
  afterEach(() => {
    for (const m of modules) m.closeCaches()
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const proc = async () => {
    vi.resetModules()
    const c: CacheModule = await import("../src/node/cache")
    c.setCacheLayout("partitioned")
    c.setCacheRoot(dir)
    modules.push(c)
    return c
  }

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`seed ${seed}`, async () => {
      const rand = random(seed)
      const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)]!
      const committed = new Map<string, unknown>()
      let overlay = new Overlay()
      let main = await proc()
      expect(main.startCacheRun()).toBe(0)
      let worker: CacheModule | undefined
      let step = 0
      const log: string[] = []

      const expected = () => {
        const state = new Map(committed)
        overlay.applyTo(state)
        return state
      }
      /** every key of caches `names` read by `c` equals the model (`state`) */
      const check = async (c: CacheModule, state = expected(), names = NAMES) => {
        for (const name of names)
          for (const key of KEYS) {
            const actual = await c.getCache(name).get(key)
            if (JSON.stringify(actual) !== JSON.stringify(state.get(`${name}\0${key}`)))
              throw new Error(
                `seed ${seed} step ${step}: ${name}/${key} is ${JSON.stringify(actual)}, expected ${JSON.stringify(state.get(`${name}\0${key}`))}\n${log.slice(-30).join("\n")}`,
              )
          }
      }
      const getWorker = async () => {
        if (!worker) {
          const run = main.getCacheRun()
          worker = await proc()
          worker.openPluginCache()
          worker.setCacheRun(run)
        }
        return worker
      }
      const endWorker = () => {
        worker?.finishCaches()
        worker = undefined
      }

      for (step = 0; step < 250; step++) {
        const r = rand()
        const name = pick(NAMES.slice(0, 2))
        const key = pick(KEYS)
        if (r < 0.3) {
          const value = { step, v: rand() }
          log.push(`set ${name}/${key}`)
          await main.getCache(name).set(key, value)
          overlay.set(name, key, value)
        } else if (r < 0.4) {
          log.push(`del ${name}/${key}`)
          await main.getCache(name).del(key)
          overlay.set(name, key, DELETED)
        } else if (r < 0.43) {
          log.push(`reset ${name}`)
          await main.getCache(name).reset()
          overlay.reset(name)
        } else if (r < 0.58) {
          // a query worker of the run (its writes are seen once it flushed them)
          const w = await getWorker()
          const cache = w.getCache("worker")
          if (rand() < 0.08) {
            log.push("worker reset")
            await cache.reset()
            overlay.reset("worker")
          } else if (rand() < 0.2) {
            log.push(`worker del ${key}`)
            await cache.del(key)
            overlay.set("worker", key, DELETED)
          } else {
            const value = { step, w: rand() }
            log.push(`worker set ${key}`)
            await cache.set(key, value)
            overlay.set("worker", key, value)
          }
          w.persistCaches()
          // (the main thread's writes may still be buffered: only the worker's own cache)
          await check(w, expected(), ["worker"])
        } else if (r < 0.7) {
          log.push("flush")
          main.persistCaches()
        } else if (r < 0.8) {
          // the end of a build: the workers finished, the run is committed, files are merged
          log.push("commit")
          endWorker()
          const merge = rand() < 0.7
          main.setMergePolicy({ maxFiles: 1 + Math.floor(rand() * 4), ratio: rand() * 4 })
          await main.commitCacheRun()
          if (merge) main.mergeCacheRuns()
          overlay.applyTo(committed)
          overlay = new Overlay()
        } else if (r < 0.87) {
          // killed after the write-behind wrote its writes: nothing is committed (the OS closes
          // its files)
          log.push("kill")
          endWorker()
          main.persistCaches()
          main.abandonCaches()
          main = await proc()
          main.startCacheRun()
          overlay = new Overlay()
        } else if (r < 0.94) {
          // the process ends without committing (a failed build), the next one starts
          log.push("exit")
          endWorker()
          main.closeCaches()
          const flushed = overlay.entries
          main = await proc()
          expect(main.startCacheRun(), `seed ${seed} step ${step}`).toBe(flushed)
          overlay = new Overlay()
        } else {
          // a successful build's end, then the next process
          log.push("reopen")
          endWorker()
          await main.commitCacheRun()
          main.mergeCacheRuns()
          main.finishCaches()
          overlay.applyTo(committed)
          overlay = new Overlay()
          main = await proc()
          expect(main.startCacheRun()).toBe(0)
        }
        await check(main)
      }
      endWorker()
      await main.commitCacheRun()
      overlay.applyTo(committed)
      main.setMergePolicy({ maxFiles: 1 })
      main.mergeCacheRuns()
      main.finishCaches()
      // (everything merged into the base: its tombstones and resets are gone)
      const lsm = path.join(dir, "caches-lsm")
      expect(fs.readdirSync(lsm).filter((f) => f !== "meta.sqlite").length).toBeLessThanOrEqual(1)
      const last = await proc()
      expect(last.startCacheRun()).toBe(0)
      await check(last, committed)
    })
  }
})
