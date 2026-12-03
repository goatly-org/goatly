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
 * 4. starting workers: the ones the start left out as soon as a measurement says they fit, one
 *    more later when memory stayed free for a moment and work is left.
 *
 * It controls on capacity, C = A + U: the memory available (A) plus the build's own (U). The
 * build's own growth lowers A as much as it raises U, so only other processes move C – the build
 * can't oscillate against itself. Its pool for the workers is P = A + ΣH − F − G (H: a worker's
 * heap and the memory of its GraphQL engine, F: the memory it leaves free, G: room for the main
 * thread). Heaps are budgeted: an equal share of P less the engines, which hold the nodes the
 * queries read – no budget gives that memory back, so a worker is never asked to drop it.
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
 * What a worker needs, N, sets how many fit (more start when P / (n + 1) ≥ N, workers retire when
 * memory is low and P / n < N). An engine loads every node of a type with the first query that
 * filters or sorts it, in one call nothing can interrupt – so memory for it is set aside before a
 * worker starts, not taken back afterwards: the build starts with as many workers as fit by an
 * estimate (`workerMb`), one of them runs a page of every template first (`sampled`), and what it
 * holds then is N: the largest engine of the run and 1.25 × the workers' live heaps. The workers
 * the start left out start as soon as they fit by that.
 *
 * Pure: no I/O, no timers – the inputs carry the time (deterministic, tested against a model).
 */

/**
 * The Int32 slots of a query worker's control word (a SharedArrayBuffer of CONTROL_SLOTS × 4
 * bytes): BUDGET (MB) is written by the main thread (0: the worker's `heapBudgetMb`), HEAP (MB,
 * after every query and render chunk, and while its engine loads the nodes of a type), LIVE (MB
 * after its old generation was last collected: by its heap check or by V8) and BEAT (a counter) by
 * the worker. A lower budget takes effect at the worker's next heap check, without a message.
 * ENGINE (MB) is the memory of the worker's GraphQL engine (@goatly/wasm: the nodes its queries
 * read and the engine's caches), counted beside its heap – no heap budget frees it. AHEAD (MB) is
 * what the engine will still take for the type it loads right now (0: it loads none). OWN (MB) is
 * LIVE without the results the worker kept for rendering when LIVE was written (before the
 * bundles exist: its heap without what the pool lets it buffer).
 */
export const WorkerControl = {
  BUDGET: 0,
  HEAP: 1,
  LIVE: 2,
  BEAT: 3,
  ENGINE: 4,
  AHEAD: 5,
  OWN: 6,
} as const
export const CONTROL_SLOTS = 7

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
  /** the memory (MB) of its GraphQL engine: the nodes its queries read (it never shrinks) */
  engineMb?: number
  /**
   * what its engine will still take (MB) for the type it loads right now, by the nodes loaded so
   * far and those the type has – no budget stops that
   */
  aheadMb?: number
  /**
   * its heap (MB) after its old generation was last collected (by its heap check, maybe with
   * caches dropped, or by V8) – its heap now when that is less
   */
  liveMb: number
  /** it answered a query batch: its engine holds the nodes of the queries it ran */
  answered?: boolean
  /** results (MB) it holds for rendering */
  bufferedMb: number
  /** its budget (MB) now */
  budgetMb: number
  /** the most budget it may get (MB): e.g. below its heap limit */
  capMb: number
  /** the kind of its message in flight */
  unit?: "query" | "render" | "flush" | "finish"
  /** its heap (without its engine's memory) and its budget (MB) when its message in flight was sent */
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
  /**
   * one worker answered a page of every page query: its heap and engine hold what a worker needs
   * (until then – for the whole run when that worker stopped before – the need is the caller's
   * estimate, at least)
   */
  sampled?: boolean
  workers: WorkerView[]
}

export interface Decision {
  zone: Zone
  /** worker id → budget (MB) */
  budgets: Map<number, number>
  /** idle workers to apply their (lower) budget now: an empty query batch */
  ping: number[]
  /**
   * a worker to stop at once (`own`: its own heap was over its budget – its pages had a try;
   * `loadingMb`: memory is still free, but the engines will take that much (MB) for the types they
   * load right now)
   */
  shed?: { id: number; own: boolean; loadingMb?: number }
  /** workers to retire */
  retire: number[]
  /** how many more workers to start */
  spawn: number
  /** what changed and why (for logs), empty when nothing did */
  note: string
}

export interface GovernorOptions {
  runtime: Runtime
  /** the most query workers */
  maxWorkers: number
  /** what a worker's heap and engine need (MB), estimated: the need until it is measured */
  needMb: number
  /** of needMb: its engine's memory (MB) – no heap budget frees it (default: 0) */
  engineMb?: number
  /**
   * what a worker takes in all (MB), estimated: the build starts with as many as fit by it
   * (default: 1.25 × needMb)
   */
  workerMb?: number
  /** memory (MB) always left free (default: see reserveFor) */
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
/** main thread's room (MB) while Vite bundles / after – on a small machine a share of its memory */
const MAIN_ROOM_BUNDLING = 512
const MAIN_ROOM = 256
/** the least a worker's heap and engine need (MB), whatever was measured */
const NEED_MIN = 96
/**
 * what a worker takes beside its heap and engine (MB): its isolate, the code it loaded, its render
 * bundle – counted for each worker that starts
 */
export const WORKER_BASE_MB = 128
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
/**
 * after such a stop the build runs no more workers than were left – at least those that ran
 * before that start – until this long (s) passed without another such stop: twice as long after
 * every further start that ends so (at most), or one more as soon as other processes free the
 * memory of a worker
 */
const CEILING_HOLD = 120
const CEILING_HOLD_MAX = 1920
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

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/**
 * The memory (MB) a build always leaves free on a machine with `limitMb` of memory: 3% of it, at
 * least 512 MB and at most 1536 MB – on a machine below 4 GB an eighth of its memory (512 MB of
 * 1 GB would leave no room for a second worker, which a small site's build has).
 */
export function memoryReserveMb(limitMb: number): number {
  return clamp(Math.round(0.03 * limitMb), Math.min(512, Math.round(limitMb / 8)), 1536)
}

/**
 * The room (MB) set aside for the main thread's own growth – while Vite bundles, and afterwards:
 * 512 and 256 MB, on a machine below 4 GB an eighth and a sixteenth of its memory.
 */
export function mainRoomMb(limitMb: number, bundlesReady: boolean): number {
  return bundlesReady
    ? clamp(Math.round(limitMb / 16), 64, MAIN_ROOM)
    : clamp(Math.round(limitMb / 8), 128, MAIN_ROOM_BUNDLING)
}

const ceil64 = (mb: number) => Math.ceil(mb / BUDGET_STEP) * BUDGET_STEP
/** a budget of at least MIN_BUDGET – unless the worker's cap is lower (e.g. a limit the user set) */
const withinCap = (mb: number, capMb: number) => Math.min(capMb, Math.max(MIN_BUDGET, mb))
const floor64 = (mb: number) => Math.floor(mb / BUDGET_STEP) * BUDGET_STEP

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
  /** pool P for the workers' heaps and engines (MB), and P − 1 s of the fall rate */
  poolMb: number
  effectivePoolMb: number
  /** heaps and engines (MB) of retiring workers: back once they stopped */
  retiringMb: number
  /** what a worker needs (MB): its heap and its engine */
  needMb: number
  /** that is measured (see GovernorInput.sampled), not the estimate */
  measured: boolean
  /** of that, the engine's memory (MB) set aside for every worker: no heap budget frees it */
  engineMb: number
  /** what the engines of the active workers hold, or will (MB): not part of the heaps' budgets */
  enginesMb: number
  /**
   * what the engines will still take (MB) for the types they load right now, when that alone is
   * why the zone is red (else 0)
   */
  loadingMb: number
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
  /** the need's prior (MB), its engine's part, and what a worker takes in all by the estimate */
  const prior = options.needMb
  const enginePrior = Math.min(prior, Math.max(0, options.engineMb ?? 0))
  const workerMb = options.workerMb ?? 1.25 * prior
  /**
   * the largest engine (MB) a worker of this build held: every worker's gets there (the same nodes
   * for the same queries), so it is not forgotten when that worker stops
   */
  let engineSeen = 0
  /** the need (MB) as measured, once it was (a later run starts by it) */
  let measuredNeed: number | undefined
  /**
   * the most workers the build runs, once a worker had to stop soon after a start: that start
   * made too many for this machine, whatever its free memory says (e.g. it slows down before the
   * memory is gone). As many as were left then – at least those that ran before the start (a
   * stall may stop more than the start added); the capacity (MB) one more worker is measured
   * from (that of the stop, or of the start when it had more: memory that only comes and goes
   * was there for the start that failed, too); how long it holds, from when (the last stop soon
   * after a start: a stall more than a minute after the last start is not put down to it – a
   * machine that stalls for other reasons every two minutes never got its last worker back –
   * also when that start's worker is its cause), and how many starts ended so
   */
  let ceiling = Infinity
  let ceilingCapacity = 0
  let ceilingHold = CEILING_HOLD
  let ceilingFrom = -Infinity
  let startsUndone = 0
  /**
   * the last start: the workers before it, the capacity (MB) it was made at – and whether a stop
   * was put down to it already (a start is one mistake, however many workers a stall stops after
   * it)
   */
  let spawnFrom = 0
  let spawnCapacity = 0
  let spawnJudged = true
  /** the workers' live heaps (MB, without their engines), smoothed */
  const live = new Map<number, number>()
  const lastSqueeze = new Map<number, number>()
  const lastPing = new Map<number, number>()
  const starting = new Set<number>()
  let state: Assessment | undefined

  /** seconds of the governor's clock */
  const secs = (ms: number) => ms / 1000 / scale

  function reserveFor(limitMb: number): number {
    return options.reserveMb ?? memoryReserveMb(limitMb)
  }
  /** what an engine takes (MB), set aside for every worker: the estimate until it is measured */
  const engineEach = (sampled: boolean | undefined) =>
    sampled ? engineSeen : Math.max(engineSeen, enginePrior)
  /** a worker's heap and its engine's memory (MB) */
  const sizeOf = (w: WorkerView) => w.heapMb + (w.engineMb ?? 0)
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
    const mainRoom = mainRoomMb(l, input.bundlesReady)
    const active = input.workers.filter((w) => !w.finished && !w.retiring)
    // (measured: a worker ran a page of every page query, and a worker that is ready tells what it
    // holds – before, the reports only raise the estimate)
    const sampled = !!input.sampled && active.some((w) => live.has(w.id))
    const engine = engineEach(sampled)
    let held = 0
    let engines = 0
    let retiring = 0
    let heapLive = 0
    let ahead = 0
    for (const w of input.workers) {
      if (w.finished) continue
      if (w.retiring) {
        retiring += sizeOf(w)
        continue
      }
      held += sizeOf(w)
      // (an engine that has not loaded its nodes yet will: that memory is spoken for)
      const loading = Math.max(0, w.aheadMb ?? 0)
      engines += Math.max((w.engineMb ?? 0) + loading, engine)
      heapLive = Math.max(heapLive, live.get(w.id) ?? 0)
      ahead += loading
    }
    const measured = engineSeen + 1.25 * heapLive
    const need = sampled ? Math.max(NEED_MIN, measured) : Math.max(prior, measured)
    // (the heaps filling their budgets leave F free: the build stays green on its own)
    const free = freeTarget(reserve)
    const pool = a + held - free - mainRoom
    // (red: what other processes take within the time to react, and what the engines take for
    // the types they load right now – a load is one call no budget stops, only stopping its
    // worker does, and that helps while the memory is still there)
    const left = a - rate * reactS
    const zone: Zone = left - ahead < reserve ? "red" : a - rate * 1 < free ? "yellow" : "green"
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
      measured: sampled,
      engineMb: engine,
      enginesMb: engines,
      loadingMb: zone === "red" && left >= reserve ? ahead : 0,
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
     * how many workers to start with (0: none fits – the caller decides): those that fit into the
     * free memory now by the estimate of what one takes – by what the workers of an earlier run of
     * this build needed, when they told. The others start during the run, once they fit by what
     * was measured. Asked when a run starts: its first workers are no start of `step` – a stop in
     * its first minute is not put down to the last start of the run before
     */
    initialCount(sample: GovernorSample, bundlesReady = false): number {
      lastSpawn = -Infinity
      const room =
        sample.availMb - 2 * reserveFor(sample.limitMb) - mainRoomMb(sample.limitMb, bundlesReady)
      const each = measuredNeed === undefined ? workerMb : measuredNeed + WORKER_BASE_MB
      // (a later run of this build: no more workers than its machine took, see `ceiling`)
      return clamp(Math.floor(room / each), 0, Math.min(options.maxWorkers, ceiling))
    },

    /** the heap budget (MB) of a worker that starts now as one of `workers` */
    initialBudget(sample: GovernorSample, workers: number, capMb: number, bundlesReady = false) {
      const room =
        sample.availMb -
        (state?.freeTargetMb ?? 2 * reserveFor(sample.limitMb)) -
        mainRoomMb(sample.limitMb, bundlesReady)
      const engine = engineEach(measuredNeed !== undefined)
      return withinCap(floor64(room / Math.max(1, workers) - engine), capMb)
    },

    /** whether a worker that ran out of memory may be replaced now */
    admitRespawn(input: GovernorInput): boolean {
      const t = secs(input.t)
      const s = assess(input, t, fallRate(t, input.sample.availMb + input.sample.ownMb), peak)
      if (s.zone === "red") return false
      const n = input.workers.filter((w) => !w.retiring && !w.finished).length
      return (
        (s.effectivePoolMb - WORKER_BASE_MB) / (n + 1) >= s.needMb ||
        (n === 0 && input.sample.availMb >= s.reserveMb + s.needMb + WORKER_BASE_MB)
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
      // live heaps (without buffered results: elastic) of ready workers, smoothed – engines as
      // they are: an engine's memory is its nodes, it only grows
      for (const w of input.workers) {
        if (w.starting) {
          starting.add(w.id)
          continue
        }
        if (starting.delete(w.id)) lastReady = t
        const x = Math.max(0, w.liveMb - w.bufferedMb)
        const prev = live.get(w.id)
        live.set(w.id, prev === undefined ? x : 0.75 * prev + 0.25 * x)
        engineSeen = Math.max(engineSeen, w.engineMb ?? 0)
      }
      const ids = new Set(input.workers.map((w) => w.id))
      for (const map of [live, lastSqueeze, lastPing])
        for (const id of map.keys()) if (!ids.has(id)) map.delete(id)
      for (const id of starting) if (!ids.has(id)) starting.delete(id)

      const s = assess(input, t, rate, peak)
      state = s
      if (s.measured) measuredNeed = s.needMb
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
        spawn: 0,
        note: "",
      }
      const notes: string[] = []
      /** a worker stops for memory: `left` keep working */
      const down = (left: number) => {
        // (a stop soon after a start: the start was a mistake – wait longer for the next, and
        // run fewer workers than it made until that held for a while)
        if (t - lastSpawn < FLAP_WINDOW) {
          cooldown = Math.min(COOLDOWN_MAX, cooldown * 2)
          if (!spawnJudged) {
            spawnJudged = true
            if (startsUndone++) ceilingHold = Math.min(CEILING_HOLD_MAX, ceilingHold * 2)
            ceiling = Math.max(1, spawnFrom, left)
            ceilingCapacity = Math.max(s.capacityMb, spawnCapacity)
          }
          // (what the ceiling's hold counts from: any stop that may be a start's doing)
          ceilingFrom = t
        }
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
          // one that answered no query batch yet, if any: it holds no page, and what its engine is
          // about to load is not loaded – else the largest (with what its engine still loads)
          const fresh = candidates.filter((w) => w.answered === false)
          const takes = (w: WorkerView) => sizeOf(w) + Math.max(0, w.aheadMb ?? 0)
          const victim = (fresh.length ? fresh : candidates).reduce((best, w) =>
            takes(w) > takes(best) ||
            (takes(w) === takes(best) &&
              (Number(w.retiring) > Number(best.retiring) ||
                (w.retiring === best.retiring && w.bufferedMb < best.bufferedMb)))
              ? w
              : best,
          )
          // (its pages had a try only when its heap grew far beyond the budget it had when they
          // were sent – a budget the governor cut since is no measure of them; its engine is none
          // either: the nodes a query loads are the next worker's to load just the same)
          const atPost = victim.unitHeapMb ?? victim.heapMb
          const budgetAtPost = victim.unitBudgetMb ?? victim.budgetMb
          const own =
            victim.heapMb - atPost > Math.max(512, 0.5 * budgetAtPost) &&
            victim.heapMb > 1.25 * Math.max(budgetAtPost, 512, prior - enginePrior)
          decision.shed = {
            id: victim.id,
            own,
            ...(s.loadingMb > 0 ? { loadingMb: Math.round(s.loadingMb) } : {}),
          }
          notes.push(`stopped a worker (${Math.round(sizeOf(victim))} MB)`)
          workers = workers.filter((w) => w !== victim)
          lastShed = t
          down(workers.filter((w) => !w.retiring && !w.finished).length)
          cooldown = Math.max(cooldown, COOLDOWN_SHED)
        }
      }

      // 2. heap budgets: an equal share of the pool less the engines (no budget frees an engine's
      // nodes), cut at once, raised slowly while memory is free
      const active = workers.filter((w) => !w.retiring && !w.finished)
      const n = Math.max(1, active.length)
      const share = floor64((s.effectivePoolMb - s.enginesMb) / n)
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
            sizeOf(y) - sizeOf(x),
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
        down(active.length - decision.retire.length)
      }

      // 4. spawn: work is left, nothing pushes back and more workers fit. The workers the start
      // left out start at once, as many as fit, as soon as what a worker needs is measured; once
      // a worker had to stop for memory, one at a time, after memory stayed free for a moment – a
      // start that turns out to be too much is undone (and the next one waits longer)
      const recentPool = Math.min(...history.filter((h) => h.t >= t - SPAWN_GREEN).map((h) => h.p))
      const count = active.length
      const startingNow = active.filter((w) => w.starting).length
      // (the count a start was too many for ends once its hold passed without a stop soon after
      // a start – the workers above it then start one at a time, as after any stop, seconds
      // apart: a stop soon after sets a ceiling again, for twice as long, at the workers that ran
      // before the last of these starts (one below where it stopped: a single worker on trial
      // took a machine that stalls for other reasons minutes longer to get its workers back) –
      // and takes one more as soon as other processes freed what a worker takes)
      if (ceiling < options.maxWorkers) {
        const takes = s.needMb + WORKER_BASE_MB
        if (t - ceilingFrom >= ceilingHold - 1e-9) ceiling = Infinity
        else if (s.capacityMb - ceilingCapacity >= takes) {
          ceiling++
          ceilingCapacity += takes
        }
      }
      const worth = (k: number) =>
        count + k <= Math.min(options.maxWorkers, ceiling) &&
        input.pending >= Math.max(50 * (count + k), SPAWN_WORK * scale * input.queriedPerSec)
      // (`k` more fit when each worker gets what one needs, and each that starts what it takes
      // beside – by the pool, not by the memory free now: the pool counts the workers' heaps and
      // engines whatever they hold, so the memory of those that still load their nodes is spoken
      // for)
      const fitsMore = (k: number) =>
        (recentPool - (k + startingNow) * WORKER_BASE_MB) / (count + k) >= s.needMb
      const wantsWorker = worth(1)
      const fits = fitsMore(1)
      const measured = s.measured && lastDown === -Infinity
      if (
        !decision.shed &&
        !decision.retire.length &&
        spawns < 4 * options.maxWorkers + 4 &&
        greenSince !== undefined &&
        (measured ||
          (!startingNow &&
            t - lastReady >= SPAWN_AFTER_READY - 1e-9 &&
            t - lastDown >= cooldown - 1e-9 &&
            t - greenSince >= SPAWN_GREEN - 1e-9)) &&
        wantsWorker &&
        fits &&
        !s.pressure
      ) {
        let k = 1
        if (measured) while (worth(k + 1) && fitsMore(k + 1)) k++
        // (starting workers can't take the memory below the reserve)
        while (k > 0 && a - s.fallRate * 1 - k * STARTING_MB < s.reserveMb) k--
        if (k > 0) {
          decision.spawn = k
          spawns += k
          lastSpawn = t
          spawnFrom = count
          spawnCapacity = s.capacityMb
          spawnJudged = false
          notes.push(k === 1 ? "starting a worker" : `starting ${k} workers`)
        }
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
