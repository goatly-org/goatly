/**
 * The memory governor of the query workers: adjusts a build to the memory that is free now, on a
 * machine other processes share. Every tick (250 ms) the main thread passes it a memory sample
 * and a view of the workers; it decides, cheapest first:
 *
 * 1. each worker's heap budget – the continuous backpressure: a worker measures its heap against
 *    it, so it drops its caches, sizes its batches and buffers results by it;
 * 2. squeezing workers (a budget at their current heap: they drop their caches at once);
 * 3. retiring workers (they finish what they hold, then stop) and shedding one (it is stopped at
 *    once, its pages are built again) when memory runs out faster than caches can be dropped;
 * 4. starting one more worker when memory stayed free for a while and work is left.
 *
 * It controls on capacity, C = A + U: the memory available (A) plus the build's own (U). The
 * build's own growth lowers A as much as it raises U, so only other processes move C – the build
 * can't oscillate against itself. Its pool for the workers' heaps is P = A + ΣH − S − G (H: the
 * workers' heaps, S: a reserve that grows with how fast other processes took memory, G: room for
 * the main thread).
 *
 * Pure: no I/O, no timers – the inputs carry the time (deterministic, tested against a model).
 */

/**
 * The Int32 slots of a query worker's control word (a SharedArrayBuffer of CONTROL_SLOTS × 4
 * bytes): BUDGET (MB) is written by the main thread (0: the worker's `heapBudgetMb`), HEAP (MB,
 * after every query and render chunk), LIVE (MB after its last heap check) and BEAT (a counter) by
 * the worker. A lower budget takes effect at the worker's next heap check, without a message.
 * WASM (MB) is the worker's private WASM memory (the WASM data side of the page queries: its input
 * and output buffers; the shared store is the main thread's), counted with its heap.
 */
export const WorkerControl = { BUDGET: 0, HEAP: 1, LIVE: 2, BEAT: 3, WASM: 4 } as const
export const CONTROL_SLOTS = 5

export type Zone = "green" | "yellow" | "red"
export type Runtime = "node" | "bun"

/** a memory sample (see memory-signals.ts) */
export interface GovernorSample {
  /** memory (MB) the build can still get now */
  availMb: number
  /** the build's own memory (MB) */
  ownMb: number
  /** the effective memory limit (MB) */
  limitMb: number
  /** cumulative PSI "some" stall time (µs), when known */
  psiSomeUs?: number
  /** age (ms) of the system reading behind availMb */
  ageMs: number
}

export interface WorkerView {
  id: number
  /** started, not ready yet */
  starting: boolean
  /** retiring: it finishes what it holds, then stops */
  retiring: boolean
  /** heap (MB) it published last (0 while starting) */
  heapMb: number
  /** its heap (MB) after its last heap check (garbage collected, maybe caches dropped) */
  liveMb: number
  /** results (MB) it holds for rendering */
  bufferedMb: number
  /** its budget (MB) now */
  budgetMb: number
  /** the most budget it may get (MB): e.g. below its heap limit */
  capMb: number
  /** the kind of its message in flight */
  unit?: "query" | "render" | "flush" | "finish"
  /** its heap and budget (MB) when its message in flight was sent */
  unitHeapMb?: number
  unitBudgetMb?: number
  /** its message in flight is one page on its last try (never stopped for memory) */
  finalAttempt: boolean
  /** it built its last page and saved its caches (it stops when the run ends) */
  finished?: boolean
}

export interface GovernorInput {
  /** ms (e.g. performance.now()) */
  t: number
  sample: GovernorSample
  /** the bundles exist (the main thread no longer runs Vite) */
  bundlesReady: boolean
  /** pages not handed out yet, retries included */
  pending: number
  /** pages queried per second (recently) */
  queriedPerSec: number
  workers: WorkerView[]
}

export interface Decision {
  zone: Zone
  /** worker id → budget (MB) */
  budgets: Map<number, number>
  /** idle workers to apply their (lower) budget now: an empty query batch */
  ping: number[]
  /** a worker to stop at once (`own`: its own heap was over its budget – its pages had a try) */
  shed?: { id: number; own: boolean }
  /** workers to retire */
  retire: number[]
  /** start one more worker */
  spawn: boolean
  /** what changed and why (for logs), empty when nothing did */
  note: string
}

export interface GovernorOptions {
  runtime: Runtime
  /** the most query workers */
  maxWorkers: number
  /** the least heap (MB) a worker needs to be useful (e.g. 512 with a shared datastore) */
  needMb: number
  /** memory (MB) always left free (default: 3% of the limit, 512–1536 MB) */
  reserveMb?: number
  /** scales every duration (tests: 0.1 runs ten times as fast); rates are per scaled second */
  timeScale?: number
}

/** the tick (s) the governor is made for */
export const TICK = 0.25
/** below this the fall rate of the capacity (MB/s) is noise */
const RATE_DEADBAND = 128
/** half-life (s) of the peak fall rate */
const PEAK_HALF_LIFE = 120
/** least / most worker budget step (MB): budgets are multiples */
const BUDGET_STEP = 64
export const MIN_BUDGET = 256
/** budgets rise by at most this factor per tick (cuts are at once) */
const RAISE = 1.05
/** main thread's room (MB) while Vite bundles / after */
const MAIN_ROOM_BUNDLING = 512
const MAIN_ROOM = 256
/** a worker is squeezed / pinged at most every (s) */
const SQUEEZE_EVERY = 2
/** retire: low on memory for (s), at most every (s) */
const RETIRE_AFTER = 1
const RETIRE_EVERY = 2
/** spawn: green for (s), since the last worker became ready (s) */
const SPAWN_GREEN = 5
const SPAWN_AFTER_READY = 5
/** spawn cooldown after a retire or shed (s): from, after a shed, at most */
const COOLDOWN = 20
const COOLDOWN_SHED = 60
const COOLDOWN_MAX = 320
/** a retire or shed within this (s) after a spawn doubles the cooldown; calm this long halves it */
const FLAP_WINDOW = 60
const CALM = 120
/** PSI "some" share above which memory is under pressure (no raise, no spawn) */
const PSI_PRESSURE = 0.05

const ceil64 = (mb: number) => Math.ceil(mb / BUDGET_STEP) * BUDGET_STEP
/** a budget of at least MIN_BUDGET – unless the worker's cap is lower (e.g. a limit the user set) */
const withinCap = (mb: number, capMb: number) => Math.min(capMb, Math.max(MIN_BUDGET, mb))
const floor64 = (mb: number) => Math.floor(mb / BUDGET_STEP) * BUDGET_STEP
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** derived quantities of a tick (exported for logs and tests) */
export interface Assessment {
  zone: Zone
  /** capacity C = A + U (MB) */
  capacityMb: number
  /** fall rate of C (MB/s) and its decaying peak */
  fallRate: number
  peakFallRate: number
  /** reserve S (MB) and the main thread's room G (MB) */
  reserveMb: number
  mainRoomMb: number
  /** pool P for the workers' heaps (MB), and P − 1 s of the fall rate */
  poolMb: number
  effectivePoolMb: number
  /** heaps (MB) of retiring workers: back once they stopped */
  retiringMb: number
  /** what a worker needs (MB) */
  needMb: number
  /** memory is under pressure (PSI) */
  pressure: boolean
}

export function createMemoryGovernor(options: GovernorOptions) {
  const scale = options.timeScale && options.timeScale > 0 ? options.timeScale : 1
  const killLatency = options.runtime === "bun" ? 0.25 : 0.05
  /** capacity, pool and PSI by time (s) – the last 10 s */
  const history: Array<{ t: number; c: number; p: number; psi?: number }> = []
  let lastT: number | undefined
  let peak = 0
  let lagPeak = 0
  let greenSince: number | undefined
  let lowSince: number | undefined
  let lastShed = -Infinity
  let lastRetire = -Infinity
  let lastDown = -Infinity
  let lastSpawn = -Infinity
  let lastReady = -Infinity
  let lastCalm = -Infinity
  let cooldown = COOLDOWN
  let spawns = 0
  const live = new Map<number, number>()
  const lastSqueeze = new Map<number, number>()
  const lastPing = new Map<number, number>()
  const starting = new Set<number>()
  let state: Assessment | undefined

  /** seconds of the governor's clock */
  const secs = (ms: number) => ms / 1000 / scale

  function reserveFor(limitMb: number): number {
    return options.reserveMb ?? clamp(Math.round(0.03 * limitMb), 512, 1536)
  }
  /** the reserve now: more after fast drops (at most a quarter of the memory – not the user's) */
  function reserveNow(limitMb: number, peakRate: number, reactS: number): number {
    const grown = Math.min(0.25 * limitMb, Math.max(reserveFor(limitMb), peakRate * reactS))
    return Math.max(options.reserveMb ?? 0, grown)
  }

  /** the fall rate of C over the last second (MB/s, 0 within the deadband) */
  function fallRate(t: number, c: number): number {
    let then: { t: number; c: number } | undefined
    for (const h of history) {
      if (h.t >= t - 1) {
        then = h
        break
      }
    }
    if (!then || t - then.t <= 0) return 0
    const rate = (then.c - c) / Math.max(t - then.t, TICK)
    return rate > RATE_DEADBAND ? rate : 0
  }

  function psiShare(t: number, psi: number | undefined): number {
    if (psi === undefined) return 0
    const then = history.find((h) => h.t >= t - 10 && h.psi !== undefined)
    if (!then || t - then.t <= 0) return 0
    return (psi - then.psi!) / 1e6 / ((t - then.t) * scale)
  }

  function assess(input: GovernorInput, t: number, rate: number, peakRate: number): Assessment {
    const { availMb: a, ownMb: u, limitMb: l } = input.sample
    const reactS = clamp(TICK + lagPeak + secs(input.sample.ageMs) + killLatency, 0.5, 3)
    const reserve = reserveNow(l, peakRate, reactS)
    const mainRoom = input.bundlesReady ? MAIN_ROOM : MAIN_ROOM_BUNDLING
    let heaps = 0
    let retiring = 0
    let need = options.needMb
    for (const w of input.workers) {
      if (w.finished) continue
      if (w.retiring) {
        retiring += w.heapMb
        continue
      }
      heaps += w.heapMb
      const x = live.get(w.id)
      if (x !== undefined) need = Math.max(need, 1.25 * x)
    }
    // (the heaps filling their budgets leave 2 × the reserve free: the build stays green on its own)
    const pool = a + heaps - 2 * reserve - mainRoom
    const zone: Zone =
      a - rate * reactS < reserve ? "red" : a - rate * 1 < 2 * reserve ? "yellow" : "green"
    return {
      zone,
      capacityMb: a + u,
      fallRate: rate,
      peakFallRate: peakRate,
      reserveMb: reserve,
      mainRoomMb: mainRoom,
      poolMb: pool,
      effectivePoolMb: pool - rate * 1,
      retiringMb: retiring,
      needMb: need,
      pressure: psiShare(t, input.sample.psiSomeUs) > PSI_PRESSURE,
    }
  }

  return {
    get state() {
      return state
    },
    get cooldown() {
      return cooldown
    },

    /** how many workers to start with (0: none fits – the main thread builds) */
    initialCount(sample: GovernorSample, bundlesReady = false): number {
      const room =
        sample.availMb -
        2 * reserveFor(sample.limitMb) -
        (bundlesReady ? MAIN_ROOM : MAIN_ROOM_BUNDLING)
      return clamp(Math.floor(room / (1.25 * options.needMb)), 0, options.maxWorkers)
    },

    /** the budget (MB) of a worker that starts now, next to `others` */
    initialBudget(sample: GovernorSample, workers: number, capMb: number, bundlesReady = false) {
      const room =
        sample.availMb -
        2 * reserveFor(sample.limitMb) -
        (bundlesReady ? MAIN_ROOM : MAIN_ROOM_BUNDLING)
      return withinCap(floor64(room / Math.max(1, workers)), capMb)
    },

    /** whether a worker that ran out of memory may be replaced now */
    admitRespawn(input: GovernorInput): boolean {
      const t = secs(input.t)
      const s = assess(input, t, fallRate(t, input.sample.availMb + input.sample.ownMb), peak)
      if (s.zone === "red") return false
      const n = input.workers.filter((w) => !w.retiring && !w.finished).length
      return (
        s.effectivePoolMb / (n + 1) >= s.needMb ||
        (n === 0 && input.sample.availMb >= s.reserveMb + s.needMb)
      )
    },

    step(input: GovernorInput): Decision {
      const t = secs(input.t)
      const dt = lastT === undefined ? TICK : t - lastT
      lastT = t
      lagPeak = Math.max(dt - TICK, lagPeak * Math.pow(0.5, dt / 30))
      const c = input.sample.availMb + input.sample.ownMb
      const rate = fallRate(t, c)
      peak = Math.max(rate, peak * Math.pow(0.5, dt / PEAK_HALF_LIFE))
      // live sizes (without buffered results: elastic) of ready workers, smoothed
      for (const w of input.workers) {
        if (w.starting) {
          starting.add(w.id)
          continue
        }
        if (starting.delete(w.id)) lastReady = t
        const x = Math.max(0, w.liveMb - w.bufferedMb)
        const prev = live.get(w.id)
        live.set(w.id, prev === undefined ? x : 0.75 * prev + 0.25 * x)
      }
      const ids = new Set(input.workers.map((w) => w.id))
      for (const map of [live, lastSqueeze, lastPing])
        for (const id of map.keys()) if (!ids.has(id)) map.delete(id)
      for (const id of starting) if (!ids.has(id)) starting.delete(id)

      const s = assess(input, t, rate, peak)
      state = s
      history.push({ t, c, p: s.poolMb, psi: input.sample.psiSomeUs })
      while (history.length && history[0]!.t < t - 10) history.shift()
      if (s.zone === "green") greenSince ??= t
      else greenSince = undefined
      if (s.zone === "green") lowSince = undefined
      else lowSince ??= t
      const a = input.sample.availMb
      const decision: Decision = {
        zone: s.zone,
        budgets: new Map(),
        ping: [],
        retire: [],
        spawn: false,
        note: "",
      }
      const notes: string[] = []
      const down = () => {
        // (a stop soon after a start: the start was a mistake – wait longer for the next)
        if (t - lastSpawn < FLAP_WINDOW) cooldown = Math.min(COOLDOWN_MAX, cooldown * 2)
        lastDown = t
      }

      // 1. shed: memory runs out faster than caches can be dropped
      let workers = input.workers
      const shedEvery = options.runtime === "bun" ? 2 * TICK : TICK
      if (s.zone === "red" && t - lastShed >= shedEvery - 1e-9) {
        const candidates = workers.filter(
          (w) => w.unit !== "finish" && !w.finished && !w.finalAttempt,
        )
        // (never the last one that still builds pages, unless memory is nearly gone)
        const building = workers.filter((w) => w.unit !== "finish" && !w.finished).length
        if (candidates.length && (building > 1 || a < s.reserveMb / 2)) {
          const victim = candidates.reduce((best, w) =>
            w.heapMb > best.heapMb ||
            (w.heapMb === best.heapMb &&
              (Number(w.retiring) > Number(best.retiring) ||
                (w.retiring === best.retiring && w.bufferedMb < best.bufferedMb)))
              ? w
              : best,
          )
          // (its pages had a try only when its heap grew far beyond the budget it had when they
          // were sent – a budget the governor cut since is no measure of them)
          const atPost = victim.unitHeapMb ?? victim.heapMb
          const budgetAtPost = victim.unitBudgetMb ?? victim.budgetMb
          const own =
            victim.heapMb - atPost > Math.max(512, 0.5 * budgetAtPost) &&
            victim.heapMb > 1.25 * Math.max(budgetAtPost, options.needMb)
          decision.shed = { id: victim.id, own }
          notes.push(`stopped a worker (${Math.round(victim.heapMb)} MB)`)
          workers = workers.filter((w) => w !== victim)
          lastShed = t
          down()
          cooldown = Math.max(cooldown, COOLDOWN_SHED)
        }
      }

      // 2. budgets: an equal share of the pool, cut at once, raised slowly while memory is free
      const active = workers.filter((w) => !w.retiring && !w.finished)
      const n = Math.max(1, active.length)
      const share = floor64(s.effectivePoolMb / n)
      const raise = s.zone === "green" && !s.pressure
      let squeezed = 0
      for (const w of workers) {
        if (w.finished) continue
        const cur = w.budgetMb
        const target = withinCap(share, w.capMb)
        let next = Math.min(cur, w.capMb)
        if (w.retiring) next = Math.min(next, withinCap(ceil64(w.heapMb), w.capMb))
        else if (target < cur) next = target
        else if (raise) next = Math.min(target, Math.max(cur, ceil64(cur * RAISE)))
        let squeeze = false
        if (
          s.zone !== "green" &&
          !w.starting &&
          !w.retiring &&
          w.unit !== "finish" &&
          t - (lastSqueeze.get(w.id) ?? -Infinity) >= SQUEEZE_EVERY
        ) {
          // (its budget at its heap: it drops its caches at its next heap check)
          next = Math.min(next, withinCap(ceil64(w.heapMb), w.capMb))
          lastSqueeze.set(w.id, t)
          squeeze = true
          squeezed++
        }
        decision.budgets.set(w.id, next)
        if (
          (squeeze || next <= 0.75 * cur) &&
          !w.unit &&
          !w.starting &&
          t - (lastPing.get(w.id) ?? -Infinity) >= SQUEEZE_EVERY
        ) {
          decision.ping.push(w.id)
          lastPing.set(w.id, t)
        }
      }
      if (squeezed) notes.push(`squeezed ${squeezed} worker(s)`)

      // 3. retire: too little memory for this many workers for a while
      if (
        lowSince !== undefined &&
        t - lowSince >= RETIRE_AFTER - 1e-9 &&
        t - lastRetire >= RETIRE_EVERY - 1e-9 &&
        active.length >= 2 &&
        (s.effectivePoolMb + s.retiringMb) / active.length < s.needMb
      ) {
        // (retiring workers' heaps come back once they stopped)
        const keep = Math.max(1, Math.floor((s.effectivePoolMb + s.retiringMb) / s.needMb))
        const k = Math.min(Math.ceil(active.length / 2), active.length - keep)
        const order = active
          .filter((w) => !w.finalAttempt && w.unit !== "finish")
          .sort(
            (x, y) =>
              Number(y.starting) - Number(x.starting) ||
              Number(x.bufferedMb > 0) - Number(y.bufferedMb > 0) ||
              y.heapMb - x.heapMb,
          )
        decision.retire = order.slice(0, Math.max(0, k)).map((w) => w.id)
        if (decision.retire.length) {
          notes.push(`retiring ${decision.retire.length} worker(s)`)
          lastRetire = t
          down()
        }
      }

      // 4. spawn: memory stayed free and work is left
      const recentPool = history.filter((h) => h.t >= t - SPAWN_GREEN).map((h) => h.p)
      const count = workers.filter((w) => !w.retiring && !w.finished).length
      if (
        !decision.shed &&
        !decision.retire.length &&
        count < options.maxWorkers &&
        !workers.some((w) => w.starting) &&
        spawns < 4 * options.maxWorkers + 4 &&
        t - lastReady >= SPAWN_AFTER_READY - 1e-9 &&
        t - lastDown >= cooldown - 1e-9 &&
        greenSince !== undefined &&
        t - greenSince >= SPAWN_GREEN - 1e-9 &&
        Math.min(...recentPool) / (count + 1) >= 1.25 * s.needMb &&
        a >= 2 * s.reserveMb + s.needMb &&
        input.pending >= Math.max(100 * (count + 1), 20 * scale * input.queriedPerSec) &&
        !s.pressure
      ) {
        decision.spawn = true
        spawns++
        lastSpawn = t
        notes.push("starting a worker")
      }

      // calm for a while: the next start may come sooner again
      if (t - Math.max(lastDown, lastCalm) >= CALM && cooldown > COOLDOWN) {
        cooldown = Math.max(COOLDOWN, cooldown / 2)
        lastCalm = t
      }
      decision.note = notes.join(", ")
      return decision
    },
  }
}

export type MemoryGovernor = ReturnType<typeof createMemoryGovernor>
