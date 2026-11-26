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

/**
 * The writes of a run that is not committed, as its file holds them: applied over the committed
 * state in order. A start that discards the run keeps what was permanent (written by a query worker
 * or in a `withPermanentCacheWrites` scope): a key whose writes since the last reset of its cache
 * were all permanent, a reset whose cache's first reset in the run was.
 */
class Overlay {
  writes = new Map<string, { value: unknown; permanent: boolean }>()
  /** the caches reset in the run: whether the first reset was permanent */
  resets = new Map<string, boolean>()
  set(name: string, key: string, value: unknown, permanent: boolean) {
    const id = `${name}\0${key}`
    this.writes.set(id, { value, permanent: permanent && (this.writes.get(id)?.permanent ?? true) })
  }
  reset(name: string, permanent: boolean) {
    for (const id of this.writes.keys()) if (id.startsWith(`${name}\0`)) this.writes.delete(id)
    if (!this.resets.has(name)) this.resets.set(name, permanent)
  }
  applyTo(state: Map<string, unknown>) {
    for (const id of state.keys()) if (this.resets.has(id.split("\0")[0]!)) state.delete(id)
    for (const [id, { value }] of this.writes)
      if (value === DELETED) state.delete(id)
      else state.set(id, value)
  }
  /** the run of a start that discarded this one: what was permanent, still permanent */
  kept() {
    const next = new Overlay()
    for (const [name, permanent] of this.resets) if (permanent) next.reset(name, true)
    for (const [id, write] of this.writes) if (write.permanent) next.writes.set(id, write)
    return next
  }
  /** the entries the run's file holds (rows and resets) */
  get entries() {
    return this.writes.size + this.resets.size
  }
}

/**
 * The partitioned plugin cache against a model (a Map): random set/del/reset by the main thread
 * (logged, or permanent once written in a scope) and a query worker (permanent), across runs that
 * commit, runs that are discarded (a process killed before it committed: its permanent writes are
 * kept), merges with small thresholds, and processes that start again.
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
        if (r < 0.43) {
          // (in a scope: flushed before and after, so the run's file has the writes in order)
          const scoped = rand() < 0.3
          const write = async () => {
            if (r < 0.3) {
              const value = { step, v: rand() }
              log.push(`set ${name}/${key}${scoped ? " (scope)" : ""}`)
              await main.getCache(name).set(key, value)
              overlay.set(name, key, value, scoped)
            } else if (r < 0.4) {
              log.push(`del ${name}/${key}${scoped ? " (scope)" : ""}`)
              await main.getCache(name).del(key)
              overlay.set(name, key, DELETED, scoped)
            } else {
              log.push(`reset ${name}${scoped ? " (scope)" : ""}`)
              await main.getCache(name).reset()
              overlay.reset(name, scoped)
            }
          }
          if (scoped) await main.withPermanentCacheWrites(write)
          else await write()
        } else if (r < 0.58) {
          // a query worker of the run (its writes are seen once it flushed them)
          const w = await getWorker()
          const cache = w.getCache("worker")
          if (rand() < 0.08) {
            log.push("worker reset")
            await cache.reset()
            overlay.reset("worker", true)
          } else if (rand() < 0.2) {
            log.push(`worker del ${key}`)
            await cache.del(key)
            overlay.set("worker", key, DELETED, true)
          } else {
            const value = { step, w: rand() }
            log.push(`worker set ${key}`)
            await cache.set(key, value)
            overlay.set("worker", key, value, true)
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
          // killed after the write-behind wrote its writes: nothing is committed (left open), the
          // next start keeps the permanent writes
          log.push("kill")
          endWorker()
          main.persistCaches()
          const kept = overlay.kept()
          main = await proc()
          expect(main.startCacheRun(), `seed ${seed} step ${step}`).toBe(
            overlay.entries - kept.entries,
          )
          overlay = kept
        } else if (r < 0.94) {
          // the process ends without committing (a failed build), the next one starts and keeps
          // the permanent writes
          log.push("exit")
          endWorker()
          main.closeCaches()
          const kept = overlay.kept()
          main = await proc()
          expect(main.startCacheRun(), `seed ${seed} step ${step}`).toBe(
            overlay.entries - kept.entries,
          )
          overlay = kept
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
