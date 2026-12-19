/**
 * The memory governor of the query workers: lets a build use the memory that is free now, on a
 * machine other processes share, without running out of it. Every tick (250 ms) the main thread
 * passes it a memory sample and a view of the workers; it answers with each worker's heap budget
 * and with the workers to start, retire or stop.
 *
 * Nothing here is tuned to a machine or a site – what the governor needs to know, it measures:
 *
 * - **The pool.** P = A + ΣE − T: the memory available now (A), plus what the workers' heaps
 *   already took from it (E: the most a worker's heap was since it last gave memory back – a heap
 *   that shrinks keeps its pages until then), less what is left free (T). The build's own growth
 *   lowers A as much as it raises E, so only other processes move the pool: the build can't
 *   oscillate against itself.
 * - **What is left free.** T = Φ + σ. The floor Φ is never given up: 4·√limit MB (256 MB of 4 GB,
 *   512 MB of 16 GB, 1 GB of 64 GB) or `reserveMb`. The margin σ is the disturbance that was
 *   measured: the most other processes took within the time workers need to answer (a lower
 *   budget, a retirement). Before anything is measured it is Φ; either is given up within seconds
 *   (a half-life of 10 s: memory is used again soon after others took some – when they take it
 *   time and again, starts that had to be undone make the next ones wait) – but for the Φ that is
 *   assumed while the renderer bundles are built: the bundler's process is sure to take memory,
 *   and no budget holds it back. It never takes more than half of what the workers could have.
 * - **Budgets.** The pool is shared out as heap budgets (water filling: equal shares, but no
 *   worker gets less than it needs nor more than its cap). A worker measures its heap against its
 *   budget and drops its caches when it fills up – the budgets are the continuous backpressure,
 *   and when every heap fills its budget, T is what stays free.
 * - **What a worker needs.** A worker tells what its heap held right after it dropped its caches,
 *   or what it came back to when it needed them (see createHeapGuard): that – times 1.25, the room
 *   the heap guard works in – is the least budget it gets. Until a worker dropped its caches its
 *   need is not known: its live heap is an upper bound (the caches are in it) once it built pages
 *   for a moment – a worker that only loaded the site tells nothing –, and its least budget is the
 *   least there is – so caches are dropped before workers have to go.
 * - **How many workers.** More start – as many at once as fit – when the least pool of the last
 *   moments (the patience: twice the time a start takes, doubled whenever a start had to be undone
 *   soon after, halved again when one lasted) covers what the workers need plus a seat for each
 *   new one (a worker's need and the memory it takes beside its heap: by how much the build grew
 *   when workers were added – within bounds, the main thread's own growth is in it), and the time
 *   they save is at least the time they take to start.
 *   When one more is wanted and only the caches of workers whose need is not known are in the way,
 *   one of them is asked to drop them (a probe: its budget at its live heap) – then it is known.
 *   Workers retire (they finish what they hold, then stop) when what the workers need no longer
 *   fits for a moment – beside the floor and the margin that was measured: the margin that is only
 *   assumed keeps workers from starting, it sends none away.
 * - **Running out.** The governor forecasts the memory available one reaction time ahead (a tick,
 *   the tick's lag, the sample's age and the time a stop takes): what other processes took within
 *   the last such time they may take again, and the build grows on as it did – as far as its
 *   budgets let it. When the forecast is below the floor Φ, it stops as many workers at once as it
 *   takes to stay above it (their pages are built again) – those that retire anyway, then the
 *   largest, and the last worker that builds pages only when half the floor is gone.
 * - **Memory pressure.** When the system keeps stalling for memory (Linux' PSI, macOS's pressure
 *   level "critical"), the memory counted as available is not there for the taking: the pool is
 *   capped at what the workers hold (no lower than what they need), and every second the cap
 *   loses the stalled share of it; without stalls it doubles every 10 s until it is out of the
 *   way. Stalls count once they last – more than 7% of the last 10 s, where losing and doubling
 *   meet: they take the build down to one worker within seconds (a worker retires once the cap is
 *   half a worker short). Stalls that pass, like those of a container that reclaims file cache at
 *   its limit, do nothing. macOS's level "warn" – memory is tight, for as long as it is – only
 *   keeps more workers from starting (as does "critical").
 *
 * Pure: no I/O, no timers – the inputs carry the time (deterministic, tested against a model).
 */

/**
 * The Int32 slots of a query worker's control word (a SharedArrayBuffer of CONTROL_SLOTS × 4
 * bytes). BUDGET (MB) is written by the main thread (0: the worker's `heapBudgetMb`); a lower one
 * takes effect at the worker's next heap check, without a message. The worker writes the others:
 * HEAP (MB in use, after every query and render chunk), LIVE (MB in use after the last collection
 * of its old generation: at most that much is live), BEAT (a counter), PEAK (the most HEAP was
 * since the worker last gave memory back to the OS, i.e. dropped its caches: what its heap took
 * from the machine) and NEED (MB its heap has to hold, without the results it buffers – what the
 * last drop of its caches left, or what the heap came back to when it needed them; 0: not known).
 */
export const WorkerControl = { BUDGET: 0, HEAP: 1, LIVE: 2, BEAT: 3, PEAK: 4, NEED: 5 } as const
export const CONTROL_SLOTS = 6

type Zone = "green" | "yellow" | "red"
type Runtime = "node" | "bun"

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
type PressureLevel = "normal" | "warn" | "critical"

export interface WorkerView {
  id: number
  /** started, not ready yet */
  starting: boolean
  /** retiring: it finishes what it holds, then stops */
  retiring: boolean
  /** heap (MB) it published last (0 while starting) */
  heapMb: number
  /** its heap (MB) after the last collection of its old generation (else `heapMb`) */
  liveMb: number
  /** the most its heap was (MB) since it last gave memory back (unset: `heapMb`) */
  paidMb?: number
  /** what its heap has to hold (MB, without buffered results), once it measured that (else 0) */
  needMb?: number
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
  /** pages not handed out yet, retries included */
  pending: number
  /** pages queried per second (recently) */
  queriedPerSec: number
  /** the renderer bundles are built (until then the bundler's process takes memory, too) */
  bundlesReady: boolean
  workers: WorkerView[]
}

export interface Decision {
  zone: Zone
  /** worker id → budget (MB) */
  budgets: Map<number, number>
  /** idle workers to apply their (lower) budget now: an empty query batch */
  ping: number[]
  /** workers to stop at once (`own`: its own heap was over its budget – its pages had a try) */
  shed: Array<{ id: number; own: boolean }>
  /** workers to retire */
  retire: number[]
  /** how many workers to start, and the budget (MB) of each */
  spawn: number
  spawnBudgetMb: number
  /** what changed and why (for logs), empty when nothing did */
  note: string
}

export interface GovernorOptions {
  runtime: Runtime
  /** the most query workers */
  maxWorkers: number
  /**
   * what a worker's heap has to hold (MB) until the workers tell – the prior (with a shared
   * datastore: what the site's workers needed in the previous build, else 512)
   */
  needMb: number
  /** memory (MB) always left free (default: 4·√limit) */
  reserveMb?: number
  /** scales every duration (tests: 0.1 runs ten times as fast); rates are per scaled second */
  timeScale?: number
}

/** the tick (s) the governor is made for */
const TICK = 0.25
/** budgets are multiples of this (MB), and at least MIN_BUDGET (below it a heap guard has no room) */
const BUDGET_STEP = 64
export const MIN_BUDGET = 128
/** a worker's least budget is its need times this: its heap guard drops caches at 70–85% of it */
const HEADROOM = 1.25
/**
 * half-life (s) of what the governor holds back for what may come: the margin for other processes
 * (what they were seen to take, and what is assumed before the machine was watched), the cap
 * memory pressure left (the kernel's shortest average of pressure spans 10 s, too), late ticks
 */
const CAUTION = 10
/** workers answer a lower budget at their next heap check: within about a batch (s) */
const RESPONSE = 1
/** until measured: the time a worker takes to start (s), the memory it takes beside its heap (MB) */
const START = 1
const OVERHEAD = MIN_BUDGET / 2
/** the patience doubles at most this often */
const MAX_BACKOFF = 64
/**
 * the stalled share macOS's pressure levels stand for ("warn" is no stall: the system compresses
 * memory, for as long as it is tight – it only keeps workers from starting)
 */
const PRESSURE_SHARE = { normal: 0, warn: 0, critical: 0.5 } as const

const ceil64 = (mb: number) => Math.ceil(mb / BUDGET_STEP) * BUDGET_STEP
const floor64 = (mb: number) => Math.floor(mb / BUDGET_STEP) * BUDGET_STEP
/** a budget of at least MIN_BUDGET – unless the worker's cap is lower (e.g. a limit the user set) */
const withinCap = (mb: number, capMb: number) => Math.min(capMb, Math.max(MIN_BUDGET, mb))
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const halve = (dt: number, halfLife: number) => Math.pow(0.5, dt / halfLife)

/**
 * The level λ with Σ clamp(λ, least, most) = pool: equal shares of the pool, but no one gets less
 * than its least nor more than its most (0: the pool doesn't cover the least of all)
 */
export function waterLevel(pool: number, shares: Array<{ least: number; most: number }>): number {
  let least = 0
  let most = 0
  let hi = 0
  for (const s of shares) {
    least += Math.min(s.least, s.most)
    most += s.most
    hi = Math.max(hi, s.most)
  }
  if (pool <= least) return 0
  if (pool >= most) return hi
  let lo = 0
  for (let i = 0; i < 40 && hi - lo > 0.5; i++) {
    const mid = (lo + hi) / 2
    let sum = 0
    for (const s of shares) sum += clamp(mid, Math.min(s.least, s.most), s.most)
    if (sum > pool) hi = mid
    else lo = mid
  }
  return lo
}

/** the memory (MB) never given up, of a limit: 4·√limit */
export function memoryFloorMb(limitMb: number): number {
  return Math.round(4 * Math.sqrt(Math.max(0, limitMb)))
}

/** derived quantities of a tick (for logs and tests) */
interface Assessment {
  zone: Zone
  /** capacity C = A + U (MB): only other processes move it */
  capacityMb: number
  /** what other processes took within the last reaction time, as a rate (MB/s) */
  fallRate: number
  /** the reaction time (s) */
  reactS: number
  /** the memory available one reaction time ahead (MB), as forecast */
  forecastMb: number
  /** the floor Φ (MB) */
  reserveMb: number
  /** the margin for other processes σ (MB) and what memory pressure took off the pool (MB) */
  marginMb: number
  pressureMb: number
  /** the share of the last second some task stalled for memory */
  stalled: number
  /** the memory (MB) the build leaves free, T = Φ + σ */
  freeTargetMb: number
  /** pool P for the workers' heaps (MB) */
  poolMb: number
  /** what retiring workers hold (MB): back once they stopped */
  retiringMb: number
  /** what the workers need in budgets (MB) – by what is known, and by upper bounds where it is not */
  leastMb: number
  fitMb: number
  /** what a worker's heap has to hold (MB): the largest need known, else the prior */
  needMb: number
  /** the memory a worker takes beside its heap (MB), and a new worker's seat (MB) */
  overheadMb: number
  seatMb: number
  /** the time a worker takes to start (s), and the patience before more start (s) */
  startS: number
  patienceS: number
}

/** what the governor keeps of a worker */
interface Track {
  /** first seen (s) – `started`: while it was starting –, ready since (s) */
  since: number
  started: boolean
  readyAt?: number
  /** its need (MB, without buffered results): what it told, else its live heap (an upper bound) */
  needMb: number
  known: boolean
  /** probed (at most once), and while it answers: until (s), with this budget (MB) */
  probed: boolean
  probeUntil?: number
  probeBudgetMb?: number
  lastPing: number
}

/** a worker that takes part in the pool, as assessed */
interface Share {
  w: WorkerView
  track?: Track
  /** its need is known (it told it) */
  known: boolean
  /** ready for long enough that its numbers mean something */
  settled: boolean
  /** what it paid for (MB) */
  paidMb: number
  /** its least budget (MB), its least by an upper bound of its need, and assuming a typical need */
  least: number
  fit: number
  hope: number
}

export function createMemoryGovernor(options: GovernorOptions) {
  const scale = options.timeScale && options.timeScale > 0 ? options.timeScale : 1
  const killLatency = options.runtime === "bun" ? 0.25 : 0.05
  /** capacity, own memory, pool and PSI by time (s) */
  const history: Array<{ t: number; c: number; u: number; p: number; psi?: number }> = []
  const tracks = new Map<number, Track>()
  /**
   * what the heap of each worker had to hold (MB) and whether the worker told so (else: its live
   * heap, an upper bound), also of workers that are gone (by track: a worker's id is taken again –
   * by its replacement, a worker that starts later, the next run)
   */
  const needs = new Map<Track, { mb: number; told: boolean }>()
  let lastT: number | undefined
  let lagPeak = 0
  /** when the governor began to watch the machine (s), and whether the bundles are built yet */
  let watching: number | undefined
  let bundling = false
  /** the most other processes took within the time the workers need to answer (MB), fading */
  let disturbance = 0
  /** the cap memory pressure put on the pool (MB) */
  let pressureCap = Infinity
  let stalled = 0
  /** since when pages are queried (s) */
  let querying: number | undefined
  /** the memory a worker takes beside its heap (MB), and the build's own memory without workers */
  let overhead = OVERHEAD
  let baseOwn: number | undefined
  /** the build's own memory beyond the workers' heaps (MB), when it had `n` ready workers */
  let anchor: { n: number; rest: number } | undefined
  /** what a worker's heap has to hold (MB), as the workers last showed */
  let lastNeedMb: number | undefined
  let startS = START
  let startKnown = false
  let backoff = 1
  let lastBackoff = -Infinity
  let lastShed = -Infinity
  let lastDown = -Infinity
  let lastSpawn = -Infinity
  let lastReady = -Infinity
  let overSince: number | undefined
  let state: Assessment | undefined

  /** seconds of the governor's clock */
  const secs = (ms: number) => ms / 1000 / scale
  const floorFor = (limitMb: number) => options.reserveMb ?? memoryFloorMb(limitMb)
  /** how long a worker is watched before its numbers count, and before more workers start (s) */
  const settleS = () => Math.max(RESPONSE, 2 * startS)
  /** a worker's numbers count: it has been building pages for that long (an idle heap tells nothing) */
  const settled = (k: Track, t: number) =>
    k.readyAt !== undefined && t - Math.max(k.readyAt, querying ?? Infinity) >= settleS() - 1e-9
  const patienceS = () => backoff * settleS()
  const reactS = (sample: GovernorSample) =>
    clamp(TICK + lagPeak + secs(sample.ageMs) + killLatency, 2 * TICK, 3)
  /**
   * the margin σ (MB) when the workers could have `room` MB beyond the floor: what was measured –
   * or, fading as the machine is watched, the floor – and at most half of that room
   */
  const marginFor = (floorMb: number, room: number, t?: number) => {
    // (nothing of what is only assumed is given up while the bundles are built: the bundler's
    // process is sure to take memory, and no budget holds it back)
    const assumed =
      floorMb *
      (bundling || watching === undefined || t === undefined ? 1 : halve(t - watching, CAUTION))
    return Math.min(Math.max(disturbance, assumed), Math.max(0, room / 2))
  }
  /** a new worker's heap budget at least (MB), for a need */
  const seatHeap = (needMb: number) => Math.max(MIN_BUDGET, ceil64(HEADROOM * needMb))

  /**
   * the share of the last `window` s some task stalled for memory (`whole`: of all of the window,
   * also while less of it was watched)
   */
  function stalledShare(t: number, sample: GovernorSample, window: number, whole = false): number {
    const level = sample.pressureLevel ? PRESSURE_SHARE[sample.pressureLevel] : 0
    if (sample.psiSomeUs === undefined) return level
    const then = history.find((h) => h.t >= t - window - 1e-9 && h.psi !== undefined)
    if (!then || t - then.t <= 0) return level
    const span = whole ? window : t - then.t
    return Math.max(level, clamp((sample.psiSomeUs - then.psi!) / 1e6 / (span * scale), 0, 1))
  }

  /** follows the workers: when they became ready, what they need */
  function follow(input: GovernorInput, t: number) {
    const ids = new Set<number>()
    for (const w of input.workers) {
      ids.add(w.id)
      let k = tracks.get(w.id)
      // (a replacement takes over the id of the worker it replaces)
      if (!k || (w.starting && k.readyAt !== undefined)) {
        k = {
          since: t,
          started: w.starting,
          needMb: 0,
          known: false,
          probed: false,
          lastPing: -Infinity,
        }
        tracks.set(w.id, k)
      }
      if (w.starting) continue
      if (k.readyAt === undefined) {
        k.readyAt = t
        lastReady = t
        // (how long a start takes: of the workers that were seen starting)
        if (k.started) {
          const took = t - k.since + TICK
          startS = startKnown ? 0.5 * startS + 0.5 * took : took
          startKnown = true
        }
      }
      if (w.finished) continue
      k.known = (w.needMb ?? 0) > 0
      k.needMb = k.known ? w.needMb! : Math.max(0, w.liveMb - w.bufferedMb)
      if (k.known) k.probeUntil = undefined
      if (settled(k, t)) needs.set(k, { mb: k.needMb, told: k.known })
    }
    for (const id of tracks.keys()) if (!ids.has(id)) tracks.delete(id)
  }

  function assess(input: GovernorInput, t: number) {
    const { availMb: a, ownMb: u, limitMb } = input.sample
    const floorMb = floorFor(limitMb)
    const react = reactS(input.sample)
    const c = a + u
    // what other processes took, and how much the build grew, within the last reaction time
    let dropped = 0
    let grew = 0
    for (const h of history) {
      if (h.t < t - react - 1e-9) continue
      dropped = Math.max(dropped, h.c - c)
      grew = Math.max(grew, u - h.u)
    }
    // what a worker's heap has to hold: the largest need known – else the largest upper bound of
    // the workers that ran for a moment, else the prior
    let needKnown = 0
    let needBound = 0
    let anyKnown = false
    let anyBound = false
    for (const w of input.workers) {
      const k = tracks.get(w.id)
      if (!k || w.starting || w.finished || k.readyAt === undefined) continue
      if (k.known) {
        anyKnown = true
        needKnown = Math.max(needKnown, k.needMb)
      } else if (settled(k, t)) {
        anyBound = true
        needBound = Math.max(needBound, k.needMb)
      }
    }
    if (anyKnown || anyBound) lastNeedMb = anyKnown ? needKnown : needBound
    const needMb = lastNeedMb ?? options.needMb
    const seatHeapMb = seatHeap(needMb)
    const seatMb = seatHeapMb + overhead

    const shares: Share[] = []
    let paid = 0
    let retiringMb = 0
    let slack = 0
    let starting = 0
    /** what the build uses that neither the main thread nor a ready worker accounts for (MB) */
    let unaccounted = baseOwn === undefined ? 0 : u - baseOwn
    for (const w of input.workers) {
      const paidMb = Math.max(w.paidMb ?? 0, w.heapMb)
      unaccounted -= paidMb + (w.starting ? 0 : overhead)
      if (w.finished) continue
      if (w.retiring) {
        retiringMb += paidMb + overhead
        continue
      }
      paid += paidMb
      const track = tracks.get(w.id)
      const least = withinCap(MIN_BUDGET, w.capMb)
      if (w.starting || !track || track.readyAt === undefined) {
        starting++
        slack += seatMb
        const seat = withinCap(seatHeapMb, w.capMb)
        shares.push({
          w,
          track,
          known: false,
          settled: false,
          paidMb,
          least,
          fit: seat,
          hope: seat,
        })
        continue
      }
      slack += Math.max(0, w.budgetMb - w.heapMb)
      const isSettled = settled(track, t)
      const own = withinCap(ceil64(HEADROOM * track.needMb + w.bufferedMb), w.capMb)
      // (not known: when the others' needs are, it is hoped to need no more than they do)
      const hope = track.known
        ? own
        : Math.min(
            own,
            anyKnown ? withinCap(ceil64(HEADROOM * needKnown + w.bufferedMb), w.capMb) : least,
          )
      shares.push({
        w,
        track,
        known: track.known,
        settled: isSettled,
        paidMb,
        least: track.known ? own : least,
        // (before it built pages, its heap tells nothing: a seat, like one that starts)
        fit: isSettled || track.known ? own : Math.max(own, withinCap(seatHeapMb, w.capMb)),
        hope,
      })
    }
    // what the workers that start took already – their heaps are not published yet –, and what
    // they take on top of their heaps
    const startingMb = clamp(unaccounted, 0, starting * seatMb) - starting * overhead
    /** what the workers could have beyond the floor (MB) */
    const room = a + paid + startingMb - floorMb
    const sigma = marginFor(floorMb, room, t)
    const free = floorMb + sigma
    // (memory pressure caps it)
    const uncapped = room - sigma
    const pool = Math.min(uncapped, pressureCap)
    const forecast = a - Math.max(0, dropped) - Math.min(Math.max(0, grew), slack)
    let leastMb = 0
    let fitMb = 0
    let hopeMb = 0
    for (const s of shares) {
      leastMb += s.least
      fitMb += s.fit
      hopeMb += s.hope
    }
    // what the workers that run may keep: workers start only beside the whole margin, and stay
    // unless what they need doesn't fit beside what other processes were seen to take (what
    // retiring workers hold comes back once they stopped). Memory pressure is no hard bound: its
    // cap counts once half a worker doesn't fit
    const eventualMb = Math.min(
      room - Math.min(disturbance, Math.max(0, room / 2)) + retiringMb,
      pressureCap + (shares.length ? leastMb / (2 * shares.length) : 0),
    )
    const zone: Zone =
      forecast < floorMb ? "red" : a < free || leastMb > eventualMb ? "yellow" : "green"
    const assessment: Assessment = {
      zone,
      capacityMb: c,
      fallRate: Math.max(0, dropped) / react,
      reactS: react,
      forecastMb: forecast,
      reserveMb: floorMb,
      marginMb: sigma,
      pressureMb: Math.max(0, uncapped - pool),
      stalled,
      freeTargetMb: free,
      poolMb: pool,
      retiringMb,
      leastMb,
      fitMb,
      needMb,
      overheadMb: overhead,
      seatMb,
      startS,
      patienceS: patienceS(),
    }
    return { assessment, shares, hopeMb, anyKnown, seatHeapMb, eventualMb }
  }

  return {
    get state() {
      return state
    },
    /** how long memory has to be there before more workers start (s) */
    get patience() {
      return patienceS()
    },

    /**
     * what a worker's heap of this site had to hold in this build (MB): the most of what its
     * workers told – or of their live heaps, where they never had to drop their caches –, those
     * that are gone and those of earlier runs included. The prior of the next build (undefined: no
     * worker ran for long enough)
     */
    get learnedNeedMb(): number | undefined {
      let most = 0
      for (const need of needs.values()) most = Math.max(most, need.mb)
      return most > 0 ? Math.ceil(most) : undefined
    },

    /**
     * the most of what its workers told (see learnedNeedMb; undefined: none had to drop its
     * caches) – a measurement, where the live heap of a worker that never told is an upper bound
     */
    get toldNeedMb(): number | undefined {
      let most = 0
      for (const need of needs.values()) if (need.told) most = Math.max(most, need.mb)
      return most > 0 ? Math.ceil(most) : undefined
    },

    /**
     * how many workers to start with (0: none fits – the main thread builds): those whose seats fit
     * into the free memory now; more start during the run as memory turns out to be there. Asked
     * when a run of the workers starts: what the governor followed of an earlier run's workers and
     * ticks ends here (what it learned stays: needs, a worker's start and overhead, the patience)
     */
    initialCount(sample: GovernorSample): number {
      const floorMb = floorFor(sample.limitMb)
      const room = sample.availMb - floorMb - marginFor(floorMb, sample.availMb - floorMb, lastT)
      baseOwn = sample.ownMb
      anchor = undefined
      overSince = undefined
      querying = undefined
      lastT = undefined
      lagPeak = 0
      tracks.clear()
      // (the cap was on what that run's workers held, and the stalls were under them: those that
      // last from here on put a new one on this run's)
      pressureCap = Infinity
      for (const h of history) h.psi = undefined
      const needMb = state?.needMb ?? options.needMb
      return clamp(Math.floor(room / (seatHeap(needMb) + overhead)), 0, options.maxWorkers)
    },

    /** whether a worker that ran out of memory may be replaced now */
    admitRespawn(input: GovernorInput): boolean {
      const t = secs(input.t)
      // (the worker to replace is gone: its replacement, under its id, is followed anew – also
      // when the one it replaces never got ready)
      const ids = new Set(input.workers.map((w) => w.id))
      for (const id of tracks.keys()) if (!ids.has(id)) tracks.delete(id)
      const { assessment: s, seatHeapMb } = assess(input, t)
      if (s.zone === "red") return false
      const n = input.workers.filter((w) => !w.retiring && !w.finished).length
      return (
        s.fitMb + s.seatMb <= s.poolMb ||
        (n === 0 && input.sample.availMb >= s.reserveMb + seatHeapMb + s.overheadMb)
      )
    },

    step(input: GovernorInput): Decision {
      const t = secs(input.t)
      const dt = lastT === undefined ? TICK : Math.max(0, t - lastT)
      lastT = t
      lagPeak = Math.max(dt - TICK, lagPeak * halve(dt, CAUTION))
      const { availMb: a, ownMb: u, limitMb } = input.sample
      const c = a + u
      const floorMb = floorFor(limitMb)
      if (input.queriedPerSec > 0) querying ??= t
      follow(input, t)

      // σ: the most other processes took within the time the workers need to answer – a lower
      // budget at their next heap check, a retirement after a moment –, forgotten within seconds
      watching ??= t
      bundling = !input.bundlesReady
      const answer = RESPONSE + 2 * reactS(input.sample)
      let took = 0
      for (const h of history) if (h.t >= t - answer - 1e-9) took = Math.max(took, h.c - c)
      disturbance = Math.max(took, disturbance * halve(dt, CAUTION))

      // memory pressure: the pool is capped at what the workers hold, and the cap loses the stalled
      // share of it every second – without stalls it doubles every 10 s, until it is out of the way
      let held = 0
      let ready = 0
      let anyStarting = false
      for (const w of input.workers) {
        if (w.starting) anyStarting = true
        else ready++
        if (!w.finished && !w.retiring) held += Math.max(w.paidMb ?? 0, w.heapMb)
      }
      stalled = stalledShare(t, input.sample, 1)
      // (stalls that last: more than the cap regains, over the time it takes to double – a system
      // that reclaims memory stalls for a moment now and then)
      const lasting = stalledShare(t, input.sample, CAUTION, true) > Math.LN2 / CAUTION
      const losing = (lasting ? stalled : 0) - Math.LN2 / CAUTION
      if (losing > 0) {
        // (it starts at what the workers hold – not below what they have to have: a short stall
        // only stops the pool from growing)
        const from = Math.min(pressureCap, Math.max(held, state?.leastMb ?? 0))
        pressureCap = Math.max(MIN_BUDGET, from * Math.exp(-losing * dt))
      } else if (pressureCap < Infinity) pressureCap *= Math.exp(-losing * dt)

      // the memory a worker takes beside its heap: by how much the build's own memory beyond the
      // workers' heaps grew when workers were added (the main thread's growth in between counts as
      // theirs: on the safe side). What the build uses without workers follows from it
      let heaps = 0
      for (const w of input.workers) heaps += Math.max(w.paidMb ?? 0, w.heapMb)
      const rest = u - heaps
      if (ready === 0) baseOwn = Math.min(baseOwn ?? Infinity, rest)
      else if (!anyStarting) {
        if (!anchor || ready <= anchor.n) anchor = { n: ready, rest }
        else if (t - lastReady >= settleS() - 1e-9) {
          // (within bounds: what the main thread took or gave back meanwhile is in the sample,
          // too)
          const measured = clamp(
            (rest - anchor.rest) / (ready - anchor.n),
            OVERHEAD / 2,
            4 * OVERHEAD,
          )
          overhead = 0.5 * overhead + 0.5 * measured
          anchor = { n: ready, rest }
        }
        baseOwn = rest - ready * overhead
      }

      const { assessment: s, shares, hopeMb, anyKnown, seatHeapMb, eventualMb } = assess(input, t)
      state = s
      if (losing <= 0 && s.pressureMb === 0) pressureCap = Infinity
      history.push({ t, c, u, p: s.poolMb, psi: input.sample.psiSomeUs })
      const keep = Math.max(CAUTION, patienceS() + 1)
      while (history.length && history[0]!.t < t - keep) history.shift()

      const decision: Decision = {
        zone: s.zone,
        budgets: new Map(),
        ping: [],
        shed: [],
        retire: [],
        spawn: 0,
        spawnBudgetMb: 0,
        note: "",
      }
      const notes: string[] = []
      const patience = patienceS()
      const down = () => {
        // (a stop soon after a start: the start was a mistake – the next one waits twice as long)
        if (t - lastSpawn < 4 * patience && backoff < MAX_BACKOFF) {
          backoff *= 2
          lastBackoff = t
        }
        lastDown = t
      }

      // 1. stop workers: the forecast is below the floor – as many as it takes, largest first
      let workers = input.workers
      const gone = new Set<number>()
      const shedEvery = options.runtime === "bun" ? 2 * TICK : TICK
      // (half a tick of slack: timers fire a few ms early, and then the next stop would wait a tick)
      if (s.zone === "red" && t - lastShed >= shedEvery - TICK / 2) {
        const relief = (w: WorkerView) =>
          w.starting ? s.seatMb : Math.max(w.paidMb ?? 0, w.heapMb) + s.overheadMb
        // (those that retire go first: the others go on building)
        const candidates = workers
          .filter((w) => w.unit !== "finish" && !w.finished && !w.finalAttempt)
          .sort(
            (x, y) =>
              Number(y.retiring) - Number(x.retiring) ||
              relief(y) - relief(x) ||
              x.bufferedMb - y.bufferedMb,
          )
        // (the workers that go on building pages: also one on a page's last try, which is never
        // stopped)
        let building = workers.filter(
          (w) => w.unit !== "finish" && !w.finished && !w.retiring,
        ).length
        let missing = floorMb - s.forecastMb
        let stopped = 0
        for (const victim of candidates) {
          if (missing <= 0) break
          // (never the last one that goes on building pages, unless memory is nearly gone)
          if (!victim.retiring && building <= 1 && a >= floorMb / 2) break
          // (its pages had a try only when its heap grew far beyond the budget it had when they
          // were sent – a budget the governor cut since is no measure of them)
          const atPost = victim.unitHeapMb ?? victim.heapMb
          const budgetAtPost = victim.unitBudgetMb ?? victim.budgetMb
          const own =
            victim.heapMb - atPost > Math.max(512, 0.5 * budgetAtPost) &&
            victim.heapMb > 1.25 * Math.max(budgetAtPost, options.needMb)
          decision.shed.push({ id: victim.id, own })
          gone.add(victim.id)
          missing -= relief(victim)
          stopped += victim.heapMb
          if (!victim.retiring) building--
        }
        if (decision.shed.length) {
          notes.push(`stopped ${decision.shed.length} worker(s) (${Math.round(stopped)} MB)`)
          workers = workers.filter((w) => !gone.has(w.id))
          lastShed = t
          down()
        }
      }

      // 2. retire: what the workers need doesn't fit into the pool, for a moment – as many as it
      // takes
      let active = shares.filter((x) => !gone.has(x.w.id))
      const leastOf = (list: Share[]) => list.reduce((sum, x) => sum + x.least, 0)
      if (leastOf(active) > eventualMb) overSince ??= t
      else overSince = undefined
      if (
        overSince !== undefined &&
        t - overSince >= s.reactS - 1e-9 &&
        active.length >= 2 &&
        !decision.shed.length
      ) {
        const order = active
          .filter((x) => !x.w.finalAttempt && x.w.unit !== "finish")
          .sort(
            (x, y) =>
              Number(y.w.starting) - Number(x.w.starting) ||
              Number(x.w.bufferedMb > 0) - Number(y.w.bufferedMb > 0) ||
              y.least - x.least ||
              y.paidMb - x.paidMb,
          )
        let rest = active
        let back = 0
        for (const x of order) {
          if (rest.length <= 1 || leastOf(rest) <= eventualMb + back) break
          decision.retire.push(x.w.id)
          rest = rest.filter((y) => y !== x)
          back += s.overheadMb
        }
        if (decision.retire.length) {
          notes.push(`retiring ${decision.retire.length} worker(s)`)
          active = rest
          overSince = undefined
          down()
        }
      }

      // 3. start workers: the pool covered, for as long as the patience, what the workers need and
      // the seats of the new ones – and the time they save is at least the time they take to start.
      // The seats are set aside first (the budgets below leave them out: caches are dropped for
      // them); the workers start once the memory is free, beyond what is left free
      const n = active.length
      const fitOf = (list: Share[]) => list.reduce((sum, x) => sum + x.fit, 0)
      const since = t - patience
      let leastPool = s.poolMb
      for (const h of history) if (h.t >= since - 1e-9) leastPool = Math.min(leastPool, h.p)
      const watched = history.length > 0 && history[0]!.t <= since + TICK + 1e-9
      const during = startS * input.queriedPerSec * scale
      const pays = (k: number) =>
        input.pending >= 50 * (n + k) && input.pending >= during * (1 + (n + k) / k)
      const mayStart =
        !decision.shed.length &&
        !decision.retire.length &&
        s.zone !== "red" &&
        n < options.maxWorkers &&
        !active.some((x) => !x.settled) &&
        t - Math.max(lastReady, lastSpawn) >= settleS() - 1e-9 &&
        t - lastDown >= patience - 1e-9 &&
        // (macOS: memory is tight, or worse – the workers that run stay, no more start)
        (input.sample.pressureLevel ?? "normal") === "normal" &&
        (watched || n === 0)
      let seats = 0
      if (mayStart) {
        seats = Math.min(
          options.maxWorkers - n,
          Math.max(0, Math.floor((leastPool - fitOf(active)) / s.seatMb)),
        )
        while (seats > 0 && !pays(seats)) seats--
        if (seats > 0) {
          const k = clamp(Math.floor((s.forecastMb - s.freeTargetMb) / s.seatMb), 0, seats)
          if (k > 0) {
            decision.spawn = k
            lastSpawn = t
            notes.push(`starting ${k} worker(s)`)
          }
        } else if (
          pays(1) &&
          !active.some((x) => x.track?.probeUntil !== undefined) &&
          hopeMb + (anyKnown ? s.seatMb : MIN_BUDGET + s.overheadMb) <= leastPool
        ) {
          // 4. probe: one more worker is wanted, and only caches may be in the way – the worker
          // with the largest heap whose need is not known drops them, and tells what it needs
          const probe = active
            .filter((x) => !x.known && x.track && !x.track.probed && x.w.unit !== "finish")
            .sort((x, y) => y.fit - x.fit)[0]
          if (probe?.track) {
            probe.track.probed = true
            probe.track.probeUntil = t + 2 * RESPONSE
            // (its heap guard drops the caches when live data fills 70–85% of the budget)
            probe.track.probeBudgetMb = withinCap(floor64(probe.w.liveMb / 0.85), probe.w.capMb)
            notes.push("probing a worker")
          }
        }
      }

      // 5. budgets: the pool in equal shares – no worker gets less than it needs, nor more than
      // its cap; a retiring worker keeps what it has (at most its heap)
      const level = waterLevel(s.poolMb - seats * s.overheadMb, [
        ...active.map((x) => ({ least: x.least, most: x.w.capMb })),
        ...Array.from({ length: seats }, () => ({
          least: seatHeapMb,
          most: Math.max(seatHeapMb, s.poolMb),
        })),
      ])
      decision.spawnBudgetMb = decision.spawn ? Math.max(seatHeapMb, floor64(level)) : 0
      const share = new Map(active.map((x) => [x.w.id, x]))
      for (const w of workers) {
        if (w.finished) continue
        const x = share.get(w.id)
        let next: number
        if (!x) next = Math.min(w.budgetMb, withinCap(ceil64(w.heapMb), w.capMb))
        else {
          next = Math.min(w.capMb, Math.max(x.least, floor64(Math.min(level, w.capMb))))
          const k = x.track
          if (k?.probeUntil !== undefined) {
            if (t >= k.probeUntil) k.probeUntil = undefined
            else next = Math.min(next, k.probeBudgetMb ?? next)
          }
        }
        decision.budgets.set(w.id, next)
        // (an idle worker checks its heap when it is asked to)
        const k = tracks.get(w.id)
        if (k && !w.unit && !w.starting && next < w.heapMb && t - k.lastPing >= RESPONSE - 1e-9) {
          decision.ping.push(w.id)
          k.lastPing = t
        }
      }

      // a start that lasted: the next one may come sooner again
      if (
        backoff > 1 &&
        lastSpawn > lastDown &&
        t - Math.max(lastSpawn, lastBackoff) >= 4 * patience
      ) {
        backoff /= 2
        lastBackoff = t
      }
      decision.note = notes.join(", ")
      return decision
    },
  }
}

export type MemoryGovernor = ReturnType<typeof createMemoryGovernor>
