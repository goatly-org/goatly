/**
 * The memory governor of the query workers: adjusts a build to the memory that is free now, on a
 * machine other processes share. Every tick (250 ms) the main thread passes it a memory sample
 * and a view of the workers; it decides, cheapest first:
 *
 * 1. each worker's heap budget – the continuous backpressure: a worker measures its heap against
 *    it, so it drops its caches, sizes its batches and buffers results by it;
 * 2. squeezing workers (a budget at their current heap: they drop their caches at once – unless
 *    they dropped them before and had to build them again, see createHeapGuard: such a worker
 *    needs them, and what helps is the next step);
 * 3. retiring workers (they finish what they hold, then stop) and shedding one (it is stopped at
 *    once, its pages are built again) when memory runs out faster than caches can be dropped, or
 *    when the system slows down for memory (PSI, macOS's memory pressure);
 * 4. starting one more worker when memory stayed free for a moment and work is left.
 *
 * It controls on capacity, C = A + U: the memory available (A) plus the build's own (U). The
 * build's own growth lowers A as much as it raises U, so only other processes move C – the build
 * can't oscillate against itself. Its pool for the workers' heaps is P = A + ΣH − F − G (H: the
 * workers' heaps, F: the memory it leaves free, G: room for the main thread).
 *
 * F starts at 2S (S: a reserve that grows with how fast other processes took memory) and is
 * lowered step by step towards 1.25 S while the build uses what it has and nothing pushes back: an
 * OS often frees memory only once a process asks for it (it compresses or swaps out idle pages,
 * other programs drop caches on memory pressure), so the free memory alone understates what the
 * build can get. Trouble – memory pressure, other processes taking memory – hands back half of
 * what was taken every second (A below S, the system slowing down a lot: all of it at once), and
 * while the system keeps slowing down F rises beyond 2 S, up to 3 S. S itself is never given up:
 * below it the build stops workers.
 *
 * What a worker needs, N, sets how many fit (one more starts when P / (n + 1) ≥ N, workers retire
 * when P / n < N). Until the workers report, it is a prior: 512 MB when the page queries run in
 * JS (a worker's heap holds the nodes and caches its queries read), 256 MB when they run in WASM
 * (the nodes are in the main thread's shared store: a worker holds its renderer and its pages'
 * results). In WASM it then follows the reports, once a ready worker reported for 5 s with the
 * bundles built (its renderer loaded): 1.25 × the decaying peak of a ready worker's live heap and
 * WASM memory, plus what a worker takes beside them (its thread, V8's young generation and code:
 * ~32 MB), at least 64 MB – about 75–135 MB for 20k–100k pages (Bun: 1.7 × plus 64 MB, never below
 * the prior). In JS the reports only raise it (1.25 × a worker's live heap).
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
  /** the OS's own memory pressure level, when known (macOS) */
  pressureLevel?: PressureLevel
  /** age (ms) of the system reading behind availMb */
  ageMs: number
}

/** macOS's kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical */
export type PressureLevel = "normal" | "warn" | "critical"

export interface WorkerView {
  id: number
  /** started, not ready yet */
  starting: boolean
  /** retiring: it finishes what it holds, then stops */
  retiring: boolean
  /** heap (MB) it published last (0 while starting) */
  heapMb: number
  /**
   * its heap and WASM memory (MB) after its last heap check (garbage collected, maybe caches
   * dropped)
   */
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
  /**
   * what a worker needs (MB) until the workers report what they use – the prior (512 with a shared
   * datastore and the page queries in JS)
   */
  needMb: number
  /**
   * the need follows the workers' reports, also below `needMb` (the page queries run in WASM: a
   * worker's heap doesn't hold the nodes); otherwise the reports only raise it
   */
  learnNeed?: boolean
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
const SPAWN_GREEN = 2
const SPAWN_AFTER_READY = 3
/** spawn: at least this much work (s at the current rate) is left – a start takes a few seconds */
const SPAWN_WORK = 10
/** what a worker takes while it starts (MB), before the others dropped their caches for it */
const STARTING_MB = MIN_BUDGET
/** spawn cooldown after a retire or shed (s): from, after a shed, at most */
const COOLDOWN = 20
const COOLDOWN_SHED = 60
const COOLDOWN_MAX = 320
/** a retire or shed within this (s) after a spawn doubles the cooldown; calm this long halves it */
const FLAP_WINDOW = 60
const CALM = 120
/** PSI "some" share (last 10 s) above which memory is under pressure (no raise, no spawn) */
const PSI_PRESSURE = 0.05
/** PSI "some" share (last 2 s) at which the system slows down for memory: a worker retires */
const PSI_HEAVY = 0.2
/** pressure retires one worker at a time, at most every (s) */
const PRESSURE_RETIRE_EVERY = 5
/**
 * probe: the memory left free F goes from 2 × the reserve down to PROBE_FLOOR × the reserve, by
 * PROBE_STEP MB every PROBE_EVERY s; trouble halves what was taken (at most every PROBE_EVERY s)
 * and holds the next step back for PROBE_HOLD s, while the system slows down F rises a step every
 * PROBE_EVERY s, up to PROBE_CEIL × the reserve. When the system slowed down, the probe goes half
 * as far from then on – a step further for every PROBE_RECOVER s without trouble.
 */
const PROBE_FLOOR = 1.25
const PROBE_CEIL = 3
const PROBE_STEP = BUDGET_STEP
const PROBE_EVERY = 1
const PROBE_HOLD = 20
const PROBE_RECOVER = 30
/**
 * the need a worker learned (learnNeed): NEED_MARGIN × the peak of a ready worker's live heap and
 * WASM memory (half-life NEED_HALF_LIFE s) plus WORKER_OVERHEAD MB for what the reports don't
 * count – its thread's stack, V8's young generation and code space (measured on Node: a worker adds
 * ~90 MB of RSS next to ~60 MB of heap) – at least NEED_FLOOR MB. It replaces the prior once a ready
 * worker reported for NEED_LEARN s after the bundles were built (before, the higher of both: until
 * then a worker hasn't loaded its renderer). Bun (not measured: a worker's RSS is ~1.7 × its heap,
 * and a JSC VM beside it) has a larger margin and overhead, and the prior stays the least.
 */
const NEED_MARGIN = { node: 1.25, bun: 1.7 } as const
const NEED_HALF_LIFE = 60
export const WORKER_OVERHEAD = { node: 32, bun: 64 } as const
const NEED_FLOOR = BUDGET_STEP
const NEED_LEARN = 5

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
  /**
   * the memory (MB) the build leaves free, F: 2 S, less what the probe took (at least 1.25 S) – or
   * more while the system slows down (at most 3 S)
   */
  freeTargetMb: number
  /** pool P for the workers' heaps (MB), and P − 1 s of the fall rate */
  poolMb: number
  effectivePoolMb: number
  /** heaps (MB) of retiring workers: back once they stopped */
  retiringMb: number
  /** what a worker needs (MB) */
  needMb: number
  /** memory is under pressure (PSI, the OS's level): no raise, no spawn, no probe */
  pressure: boolean
  /** the system slows down for memory: workers retire */
  heavyPressure: boolean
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
  /**
   * probe: the memory (MB) taken beyond what 2 × the reserve leaves free (< 0: given back while the
   * system slows down); its last step and the last trouble
   */
  let probeMb = 0
  let lastProbe = -Infinity
  let lastTrouble = -Infinity
  /** how far the probe may go (MB): half of where the system slowed down, recovering slowly */
  let probeCap = Infinity
  let slowed = false
  let lastRecover = -Infinity
  let heavySince: number | undefined
  let lastPressureRetire = -Infinity
  /**
   * the need's prior (MB), whether it follows the reports, their peak (MB) and since when (s) they
   * came with the bundles built
   */
  let prior = options.needMb
  let learn = !!options.learnNeed
  let peakLive = 0
  let reportedSince: number | undefined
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

  /** what a worker needs (MB) at `t` (s), before the live sizes of the workers in JS */
  function baseNeed(t: number | undefined): number {
    if (!learn) return prior
    const rt = options.runtime === "bun" ? "bun" : "node"
    const learned = Math.max(NEED_FLOOR, NEED_MARGIN[rt] * peakLive + WORKER_OVERHEAD[rt])
    return rt === "node" &&
      reportedSince !== undefined &&
      t !== undefined &&
      t - reportedSince >= NEED_LEARN - 1e-9
      ? learned
      : Math.max(prior, learned)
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

  /** the share of the last `window` s some task stalled for memory (PSI "some") */
  function psiShare(t: number, psi: number | undefined, window: number): number {
    if (psi === undefined) return 0
    const then = history.find((h) => h.t >= t - window && h.psi !== undefined)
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
    let need = baseNeed(t)
    for (const w of input.workers) {
      if (w.finished) continue
      if (w.retiring) {
        retiring += w.heapMb
        continue
      }
      heaps += w.heapMb
      const x = live.get(w.id)
      // (in WASM the peak of the reports is the need)
      if (x !== undefined && !learn) need = Math.max(need, 1.25 * x)
    }
    // (the heaps filling their budgets leave F free: the build stays green on its own)
    const free = freeTarget(reserve)
    const pool = a + heaps - free - mainRoom
    const zone: Zone =
      a - rate * reactS < reserve ? "red" : a - rate * 1 < free ? "yellow" : "green"
    const level = input.sample.pressureLevel
    return {
      zone,
      capacityMb: a + u,
      fallRate: rate,
      peakFallRate: peakRate,
      reserveMb: reserve,
      mainRoomMb: mainRoom,
      freeTargetMb: free,
      poolMb: pool,
      effectivePoolMb: pool - rate * 1,
      retiringMb: retiring,
      needMb: need,
      pressure:
        (level !== undefined && level !== "normal") ||
        psiShare(t, input.sample.psiSomeUs, 10) > PSI_PRESSURE,
      heavyPressure: level === "critical" || psiShare(t, input.sample.psiSomeUs, 2) > PSI_HEAVY,
    }
  }

  /** the memory (MB) the build leaves free: 2 × the reserve, less what the probe took */
  function freeTarget(reserve: number): number {
    return clamp(2 * reserve - probeMb, PROBE_FLOOR * reserve, PROBE_CEIL * reserve)
  }

  return {
    get state() {
      return state
    },
    get cooldown() {
      return cooldown
    },

    /**
     * the prior of what a worker needs (MB), and whether the need follows the workers' reports also
     * below it (the page queries of the next run run in WASM) – the reports so far are kept
     */
    setNeed(needMb: number, learnNeed: boolean) {
      prior = needMb
      learn = learnNeed
    },

    /**
     * how many workers to start with (0: none fits – the main thread builds): those that fit into
     * the free memory now (with room for what a worker takes beside its heap); more start during
     * the run as memory turns out to be there
     */
    initialCount(sample: GovernorSample, bundlesReady = false): number {
      const room =
        sample.availMb -
        2 * reserveFor(sample.limitMb) -
        (bundlesReady ? MAIN_ROOM : MAIN_ROOM_BUNDLING)
      return clamp(Math.floor(room / (1.25 * baseNeed(lastT))), 0, options.maxWorkers)
    },

    /** the budget (MB) of a worker that starts now, next to `others` */
    initialBudget(sample: GovernorSample, workers: number, capMb: number, bundlesReady = false) {
      const room =
        sample.availMb -
        (state?.freeTargetMb ?? 2 * reserveFor(sample.limitMb)) -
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
      // live sizes (without buffered results: elastic) of ready workers, smoothed – and their
      // decaying peak, what a worker needs in WASM
      let reported = 0
      let any = false
      for (const w of input.workers) {
        if (w.starting) {
          starting.add(w.id)
          continue
        }
        if (starting.delete(w.id)) lastReady = t
        const x = Math.max(0, w.liveMb - w.bufferedMb)
        const prev = live.get(w.id)
        live.set(w.id, prev === undefined ? x : 0.75 * prev + 0.25 * x)
        if (w.finished) continue
        reported = Math.max(reported, x)
        any = true
      }
      peakLive = Math.max(reported, peakLive * Math.pow(0.5, dt / NEED_HALF_LIFE))
      // (with its renderer: once the bundles are built)
      if (any && input.bundlesReady) reportedSince ??= t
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
          // (its budget at its heap: it drops its caches at its next heap check – unless it needs
          // them, see createHeapGuard)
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

      // 3. retire: too little memory for this many workers for a while – or the system slows down
      // for memory (one at a time: its memory comes back once it stopped)
      const order = active
        .filter((w) => !w.finalAttempt && w.unit !== "finish")
        .sort(
          (x, y) =>
            Number(y.starting) - Number(x.starting) ||
            Number(x.bufferedMb > 0) - Number(y.bufferedMb > 0) ||
            y.heapMb - x.heapMb,
        )
      if (s.heavyPressure) heavySince ??= t
      else heavySince = undefined
      let byPressure = false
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
        decision.retire = order.slice(0, Math.max(0, k)).map((w) => w.id)
      } else if (
        heavySince !== undefined &&
        t - heavySince >= RETIRE_AFTER - 1e-9 &&
        t - Math.max(lastRetire, lastPressureRetire) >= PRESSURE_RETIRE_EVERY - 1e-9 &&
        active.length >= 2 &&
        !workers.some((w) => w.retiring && !w.finished)
      ) {
        decision.retire = order.slice(0, 1).map((w) => w.id)
        byPressure = decision.retire.length > 0
        if (byPressure) lastPressureRetire = t
      }
      if (decision.retire.length) {
        notes.push(
          `retiring ${decision.retire.length} worker(s)${byPressure ? " (memory pressure)" : ""}`,
        )
        lastRetire = t
        down()
      }

      // 4. spawn: memory stayed free for a moment, nothing pushes back and work is left – a
      // start that turns out to be too much is undone (and the next one waits longer)
      const recentPool = Math.min(...history.filter((h) => h.t >= t - SPAWN_GREEN).map((h) => h.p))
      const count = active.length
      const wantsWorker =
        count < options.maxWorkers &&
        input.pending >= Math.max(50 * (count + 1), SPAWN_WORK * scale * input.queriedPerSec)
      // (one more fits when each gets what a worker needs – by the pool, not by the memory free
      // now: heaps grow and drop their caches, the pool counts them whatever they hold)
      const fits = recentPool / (count + 1) >= s.needMb
      if (
        !decision.shed &&
        !decision.retire.length &&
        !workers.some((w) => w.starting) &&
        spawns < 4 * options.maxWorkers + 4 &&
        t - lastReady >= SPAWN_AFTER_READY - 1e-9 &&
        t - lastDown >= cooldown - 1e-9 &&
        greenSince !== undefined &&
        t - greenSince >= SPAWN_GREEN - 1e-9 &&
        wantsWorker &&
        fits &&
        // (a starting worker can't take the memory below the reserve before the others made room)
        a - s.fallRate * 1 - STARTING_MB >= s.reserveMb &&
        !s.pressure
      ) {
        decision.spawn = true
        spawns++
        lastSpawn = t
        notes.push("starting a worker")
      }

      // 5. probe: while the build could use more memory (one more worker doesn't fit, or the
      // workers' heaps fill their budgets) and nothing pushes back, it leaves a little less free –
      // the OS may free more once the build takes it. Trouble halves what was taken (memory below
      // the reserve, the system slowing down a lot: all of it) and holds the next step back; while
      // the system keeps slowing down, the build leaves more free than 2 × the reserve.
      const wantsMemory =
        (wantsWorker && !fits) ||
        active.some((w) => !w.starting && w.budgetMb < w.capMb && w.heapMb >= 0.75 * w.budgetMb)
      const slowing = s.pressure || s.heavyPressure
      const trouble = s.zone === "red" || slowing || s.fallRate > 0
      // (the system slowed down: from then on the probe goes half as far as it had gone)
      if (slowing && !slowed) probeCap = floor64(Math.max(0, probeMb) / 2)
      slowed = slowing
      if (
        !trouble &&
        probeCap < Infinity &&
        t - Math.max(lastTrouble, lastRecover) >= PROBE_RECOVER - 1e-9
      ) {
        probeCap += PROBE_STEP
        lastRecover = t
      }
      const maxProbe = Math.min(probeCap, (2 - PROBE_FLOOR) * s.reserveMb)
      const minProbe = -(PROBE_CEIL - 2) * s.reserveMb
      probeMb = clamp(probeMb, minProbe, maxProbe)
      const stepDue = t - lastProbe >= PROBE_EVERY - 1e-9
      if (trouble) lastTrouble = t
      if (s.zone === "red" || s.heavyPressure) probeMb = Math.min(probeMb, 0)
      if (trouble && stepDue && (probeMb > 0 || slowing)) {
        probeMb = probeMb > 0 ? floor64(probeMb / 2) : Math.max(minProbe, probeMb - PROBE_STEP)
        lastProbe = t
      } else if (
        !trouble &&
        stepDue &&
        s.zone === "green" &&
        t - lastTrouble >= PROBE_HOLD - 1e-9 &&
        (probeMb < 0 || (wantsMemory && probeMb < maxProbe))
      ) {
        probeMb = Math.min(maxProbe, probeMb + PROBE_STEP)
        lastProbe = t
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
