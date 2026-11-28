// Reproducible speed + memory estimate for API builds (examples/benchmark-api, small profile, 3 query
// workers) at 100k / 200k / 400k pages: cold, warm (nothing changed), one post edited.
// Implements spike-plan.json `estimationModel`. Reads only files that already exist:
//   bench/baseline/api-*.json, logs-*/api-node-{cold,warm,post}-1.log, profiles/*.txt + profile*.build.log
//   bench/results/SUMMARY.json (microbench medians/min/max), heap-attribution.json, pss-api-*.json,
//   columns.json (worker committed after image load), profile-windows.json (per-window GC, the
//   createPages distinct resolver and the workers' list/tag view bursts, made by profile-windows.mjs
//   from the raw .cpuprofiles of the same API profile runs)
// Revision 2 applies the verified critic findings (see the commit message / estimate notes): no upward
// save calibration and no node-index persist in the final save, per-window main GC instead of a
// proportional share, profile-measured worker view bursts and createPages distinct, stat-mode CPU for
// column A, incremental state load, measured worker columns memory, ids + main images counted,
// per-worker tail cap, GC-lag lower bound, both toBase ends kept, mkdir prepass worst = 0,
// existsSync split bounded by the skip segment, worker existsSync capped by 'workers busy'.
// Runs no build and no microbenchmark. Never touches the Markdown site.
//
//   node packages/little-gatsby-wasm/bench/estimate.mjs [--json out.json]
//
// Column A = Rust/WASM crates only (fs semantics of today kept: every existsSync stays).
// Column B = A + JS-only fixes (output manifest via readdir, onCreatePage fast path, mkdir prepass,
// skip the Vite rebuild when sources are unchanged, flat page context.id). Those are NOT credited to
// Rust: all of them can be done in TS without the crates.
// Every value is a range [best, worst] (time) or [low, high] (memory). Tags in the notes:
//   [M] measured (build log, profile, microbench), [P] profile share applied to a measured segment,
//   [I] interpolated 200k (no 200k profile / heap / PSS timeline exists), [C] code reading / modelled.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const B = (...p) => path.join(here, ...p)
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"))
const argv = process.argv.slice(2)
const jsonOut = argv.includes("--json") ? argv[argv.indexOf("--json") + 1] : undefined

// ---------------------------------------------------------------- range helpers
/** range [lo, hi], normalized */
const R = (a, b = a) => [Math.min(a, b), Math.max(a, b)]
const add = (...rs) => rs.reduce((s, r) => [s[0] + r[0], s[1] + r[1]], [0, 0])
/** a − b, where b is a saving range: best case subtracts the larger saving */
const minus = (a, b) => [a[0] - b[1], a[1] - b[0]]
/** end-wise a − b for CORRELATED ranges (b is a part of a, computed from the same ends) */
const sub2 = (a, b) => [a[0] - b[0], a[1] - b[1]]
const mul = (r, k) => (Array.isArray(k) ? R(r[0] * k[0], r[1] * k[1]) : R(r[0] * k, r[1] * k))
const rmax = (...rs) => [Math.max(...rs.map((r) => r[0])), Math.max(...rs.map((r) => r[1]))]
const clampR = (r, lo, hi) => R(Math.min(Math.max(r[0], lo), hi), Math.min(Math.max(r[1], lo), hi))
const f1 = (x) =>
  Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2)
const fr = (r) =>
  Math.abs(r[1] - r[0]) < 0.005 * Math.max(1, Math.abs(r[0])) ? f1(r[0]) : `${f1(r[0])}–${f1(r[1])}`

// ---------------------------------------------------------------- scales
const SCALES = [
  { key: "100k", pages: 100003, nodes: 95227, posts: 95220 },
  { key: "200k", pages: 200001, nodes: 190463, posts: 190456 },
  { key: "400k", pages: 400001, nodes: 380939, posts: 380932 },
]
for (const s of SCALES) s.listPages = s.pages - s.posts - 21 // list pages (+20 tag pages, index)

/** 200k has no profile / heap snapshot / PSS timeline: per-unit linear and geometric interpolation [I] */
const interp = (v100, v400) => {
  const lin = v100 + (v400 - v100) / 3
  const geo = v100 > 0 && v400 > 0 ? Math.sqrt(v100 * v400) : lin
  return R(lin, geo)
}
const at = (s, v100, v400) =>
  s.key === "100k" ? R(v100) : s.key === "400k" ? R(v400) : interp(v100, v400)

// ---------------------------------------------------------------- baseline: logs [M]
function parseLog(file) {
  const text = fs.readFileSync(file, "utf8")
  const steps = {}
  for (const m of text.matchAll(/^success (.+?) - ([\d.]+)s/gm)) steps[m[1]] = Number(m[2])
  const top = {}
  const sub = {}
  for (const m of text.matchAll(/^\s+[├└]─ (.+?)\s{2,}([\d.]+)s\s/gm))
    top[m[1].trim()] = Number(m[2])
  for (const m of text.matchAll(/^\s+[├└]─ (.+?) - ([\d.]+)s \(/gm)) sub[m[1].trim()] = Number(m[2])
  const busy = /workers busy ([\d.]+)s/.exec(text)
  const wall = Number(/\[measure\][^:]*: ([\d.]+)s wall/.exec(text)?.[1])
  return { steps, top, sub, busy: busy ? Number(busy[1]) : undefined, wall }
}
const baseline = {}
for (const s of SCALES) {
  const j = readJson(B("baseline", `api-${s.key}.json`)).results.api
  baseline[s.key] = {}
  for (const [sc, file] of [
    ["cold", "cold"],
    ["warm", "warm"],
    ["edit", "post"],
    ["template", "template"],
  ]) {
    const log = parseLog(B("baseline", `logs-${s.key}`, `api-node-${file}-1.log`))
    baseline[s.key][sc] = { wall: j[file][0].wall, pss: j[file][0].pss, ...log }
  }
}

// ---------------------------------------------------------------- baseline: CPU profiles [M]
/** thread blocks of an aggregated profile: [{ total, mods: {module: seconds} }]; block 0 = bin wrapper */
function parseProfile(file) {
  const blocks = []
  let cur
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const h = /^== .* total ([\d.]+)s/.exec(line)
    if (h) {
      cur = { total: Number(h[1]), mods: {} }
      blocks.push(cur)
      continue
    }
    const m = /^\s*([\d.]+)s\s+[\d.]+%\s+(.+)$/.exec(line)
    if (m && cur) cur.mods[m[2].trim()] = Number(m[1])
  }
  return blocks
}
const prof = {}
for (const [k, file, log] of [
  ["cold-100k", "cold-100k.txt", "profile.build.log"],
  ["cold-400k", "cold-400k.txt", "profile-400k-cold.build.log"],
  ["warm-100k", "warm-100k.txt", "profile-warm.build.log"],
  ["warm-400k", "warm-400k.txt", "profile-400k-warm.build.log"],
]) {
  const blocks = parseProfile(B("baseline", "profiles", file))
  const run = parseLog(B("baseline", "profiles", log))
  const [scn, scale] = k.split("-")
  // profiler overhead: module seconds are rescaled to the baseline run's wall [P]
  const factor =
    baseline[scale][scn].wall /
    Number(
      /Done building \d+ pages in ([\d.]+)s/.exec(
        fs.readFileSync(B("baseline", "profiles", log), "utf8"),
      )[1],
    )
  prof[k] = { main: blocks[1], workers: blocks.slice(2), run, factor }
}
/** baseline-scaled seconds of a module on the main thread [P] */
const mainMod = (scn, scale, ...mods) => {
  const p = prof[`${scn}-${scale}`]
  return mods.reduce((s, m) => s + (p.main.mods[m] ?? 0), 0) * p.factor
}
/** mean share of worker wall for a module [P] */
const workerShare = (scale, mod) => {
  const p = prof[`cold-${scale}`]
  return p.workers.reduce((s, w) => s + (w.mods[mod] ?? 0) / w.total, 0) / p.workers.length
}
const profAt = (s, scn, ...mods) =>
  at(s, mainMod(scn, "100k", ...mods), mainMod(scn, "400k", ...mods))

// existsSync share of the warm classify + skip segments (profile run) → applied to the baseline segments
const fsShare = (scale) => {
  const p = prof[`warm-${scale}`]
  return (
    p.main.mods["native/builtin:existsSync"] /
    (p.run.top["run page queries"] + p.run.top["build static HTML"])
  )
}

// ---------------------------------------------------------------- microbench results [M]
const SUM = readJson(B("results", "SUMMARY.json")).crates
/** {ts, wasm} medians/min/max of a metric (name prefix) at the scale */
function mb(crate, prefix, s, { exact = false } = {}) {
  const metrics = SUM[crate].metrics
  const names = Object.keys(metrics).filter((n) => (exact ? n === prefix : n.startsWith(prefix)))
  for (const n of names) {
    for (const [k, v] of Object.entries(metrics[n].scales)) {
      if (Math.abs(Number(k) - s.pages) / s.pages < 0.01) {
        const side = (x) => x && { med: x.median, lo: x.min ?? x.median, hi: x.max ?? x.median }
        return {
          ts: side(v.ts),
          wasm: side(v.wasm),
          ratio: v.ratio,
          unit: metrics[n].unit,
          name: n,
        }
      }
    }
  }
  throw new Error(`no metric ${crate} "${prefix}" at ${s.key}`)
}
/** saving ts − wasm [best, worst] in seconds from ms metrics (ts median vs wasm min/max) */
const deltaMs = (m, k = 1) =>
  R(((m.ts.med - m.wasm.lo) * k) / 1000, ((m.ts.med - m.wasm.hi) * k) / 1000)

// ---------------------------------------------------------------- heap attribution [M]
const HEAP = readJson(B("results", "heap-attribution.json"))
const snap = (scale, when) => {
  const e = HEAP.find((x) => x.scale === scale && x.when.startsWith(when))
  if (!e) throw new Error(`no snapshot ${scale} ${when}`)
  const by = {}
  for (const c of e.cats) by[c.crate] = (by[c.crate] ?? 0) + c.MB
  return { ...by, heapMB: e.heapMB, otherMB: e.otherMB }
}
const PSS = {}
for (const k of ["100k-cold", "100k-warm", "400k-cold", "400k-warm"])
  PSS[k] = readJson(B("results", `pss-api-${k}.json`))
const phase = (scale, scn, name) => PSS[`${scale}-${scn}`].perPhase[name]?.maxPssMB
// time-windowed numbers from the raw .cpuprofiles (bench/profile-windows.mjs) [M]: main-thread GC per
// build window, the createPages `distinct` resolver's inclusive CPU, the workers' list/tag view bursts
const PW = readJson(B("results", "profile-windows.json"))
/** baseline-scaled seconds of a main-thread window metric [P] */
const pwMain = (scn, scale, key) => PW[`${scn}-${scale}`].main[key] * prof[`${scn}-${scale}`].factor
const pwAt = (s, scn, key) => at(s, pwMain(scn, "100k", key), pwMain(scn, "400k", key))
/** cold workers: per-worker list/tag view burst (setup + GC inside the burst − background GC), baseline-scaled [P] */
const burst = (scale) =>
  PW[`cold-${scale}`].workers.map(
    (w) =>
      (w.setup + w.gcInBursts - w.gcRateOutside * w.burstBuckets) * prof[`cold-${scale}`].factor,
  )
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
const COLS = readJson(B("results", "columns.json"))

// ================================================================ SPEED
const COMPONENTS = [] // rows for the component table
const WARM_SKIP_A = {} // column A skip-loop segment of the warm scenario, per scale (warm runs before edit)
const note = (row) => COMPONENTS.push(row)

function speed(s, scn) {
  const b = baseline[s.key][scn]
  const top = b.top
  const segSum = Object.values(top).reduce((a, x) => a + x, 0)
  const overhead = b.wall - segSum // process start/exit outside the reported segments [M]
  const comps = {} // name → saving range (seconds, positive = faster), main-thread or worker-wall
  const nodeMb = (prefix) => mb("lg-node-index", prefix, s)

  // ---- lg-node-index: sourcing ingest bookkeeping
  if (scn === "cold") {
    const ds = nodeMb("ingest, TS datastore only")
    const bk = nodeMb("ingest total (setNode+flush+bookkeeping)")
    // datastore-only TS vs WASM for both ends (a real integration still feeds changedTypes, ticks and
    // working-copy digests back to JS, so the 'incl. bookkeeping' row is not credited) [M];
    // lo ×0.7 for overlap with the fetch
    void bk
    comps.ingest = R(((ds.ts.med - ds.wasm.hi) / 1000) * 0.7, (ds.ts.med - ds.wasm.lo) / 1000)
  } else {
    // full sync touches unchanged nodes: no touch-path microbench → logfile self time × (1 − 1/R) [P][C]
    const iw = nodeMb("ingest index work ns/node, TS datastore only")
    const tot = nodeMb("ingest, TS datastore only")
    // the logfile self time also holds the index load's Map building (credited as indexLoad):
    // take 40–70% of the TS load time out of the pool first
    const pool0 = profAt(s, "warm", "lg:node/datastore/logfile/index")
    const ldTs = nodeMb("load index, main thread").ts.med / 1000
    const pool = R(Math.max(0, pool0[0] - ldTs * 0.7), Math.max(0, pool0[1] - ldTs * 0.4))
    comps.ingest = R(pool[0] * 0.5 * (1 - 1 / tot.ratio), pool[1] * (1 - iw.wasm.med / iw.ts.med))
  }
  // ---- lg-hash: createNodeId, one call per post in every scenario (full sync) [M]
  comps.createNodeId = deltaMs(mb("lg-hash", "createNodeId small (", s))
  // ---- lg-columns: slim row is a second encode per created node (cold only; warm touches) [M]
  if (scn === "cold") {
    const sr = mb("lg-columns", "4 sourcing ns/node", s)
    comps.slimRows = R(
      (-(sr.wasm.hi - sr.ts.med) * s.nodes) / 1e9,
      (-(sr.wasm.lo - sr.ts.med) * s.nodes) / 1e9,
    )
  }
  // ---- lg-node-index: index load (initialize cache) + stale pass (warm/edit) [M]
  if (scn !== "cold") {
    comps.indexLoad = clampR(
      deltaMs(nodeMb("load index, main thread")),
      0,
      0.95 * b.steps["initialize cache"],
    )
    const st = nodeMb("stale-node pass")
    // the bench has 1% stale nodes, a full-sync build has 0 → half to all of the delta [M][C]
    comps.stale = R(deltaMs(st)[1] * 0.5, deltaMs(st)[0])
  }
  // ---- lg-columns: createPages graphql (allPost sort DESC + distinct tags) [P][M]
  {
    const setup = mb("lg-columns", "1 setup (first list", s)
    const dist = mb("lg-columns", "3 distinct(tags)", s)
    const engineSelf = profAt(
      s,
      scn === "cold" ? "cold" : "warm",
      "lg:node/schema/query",
      "lg:node/build/query",
    )
    const rLo = setup.ts.med / setup.wasm.hi
    const rHi = setup.ts.med / setup.wasm.lo
    // distinct(tags) is resolved on full nodes today: its inclusive CPU (pread + msgpackr decode of every
    // Post + engine) is measured per window in the raw profile [P]; col_distinct reads no node.
    // allPost{id slug} still resolves full nodes in graphql-js: only its sort may gain (hi: half of the
    // engine self time × (1 − 1/R)). The ordinals → id strings materialize is charged once [M].
    // The GC of the removed decodes is credited in mainGc (gcCreatePages), not here.
    const distIncl = pwAt(s, scn === "cold" ? "cold" : "warm", "distinctIncl")
    const mat = nodeMb("getNodeIdsByType(Post) string[] (wasm: materialize)")
    void rLo
    comps.createPagesQueries = R(
      distIncl[0] * 0.8 - dist.wasm.hi / 1000 - (mat.wasm.hi - mat.ts.med) / 1000,
      distIncl[1] +
        engineSelf[1] * 0.5 * (1 - 1 / rHi) -
        dist.wasm.lo / 1000 -
        (mat.wasm.lo - mat.ts.med) / 1000,
    )
  }

  // ---- lg-incremental: classify / skip-loop CPU (fs kept) [M], bounded by the non-fs share [P]
  const inc = (p) => mb("lg-incremental", p, s)
  const exN = inc("2c existsSync ×2N").ts.med / 2 / 1000 // bench seconds for N existsSync
  const warmB = baseline[s.key].warm
  const fsWarmShare = at(s, fsShare("100k"), fsShare("400k"))
  const exReal = mul(R(warmB.top["run page queries"] + warmB.top["build static HTML"]), fsWarmShare) // 3N existsSync, real [P]
  const perCall = mul(exReal, 1 / (3 * s.pages)) // seconds per existsSync in a real build
  const cls = inc("2 classify, nothing changed (WASM: trusted")
  const loop = inc("3 unchanged-HTML loop")
  // column A keeps the fs checks: the matching WASM configuration is the stat manifest (fs results cross
  // the boundary), whose CPU beyond its own 2N existsSync is charged; split between classify and the
  // loop in proportion to the trusted-manifest deltas [M]
  const stat = inc("2 classify, nothing changed (WASM: stat")
  const dC0 = R(
    cls.ts.med / 1000 - exN - cls.wasm.lo / 1000,
    cls.ts.med / 1000 - exN - cls.wasm.hi / 1000,
  )
  const dK0 = R(
    loop.ts.med / 1000 - 2 * exN - loop.wasm.lo / 1000,
    loop.ts.med / 1000 - 2 * exN - loop.wasm.hi / 1000,
  )
  const tsCpu = cls.ts.med / 1000 - exN + loop.ts.med / 1000 - 2 * exN
  const dS = R(
    tsCpu - (stat.wasm.lo / 1000 - 2 * exN) - loop.wasm.lo / 1000,
    tsCpu - (stat.wasm.hi / 1000 - 2 * exN) - loop.wasm.hi / 1000,
  )
  const kStat = R(dS[0] / (dC0[0] + dK0[0]), dS[1] / (dC0[1] + dK0[1]))
  const dC = R(dC0[0] * kStat[0], dC0[1] * kStat[1])
  const dK = R(dK0[0] * kStat[0], dK0[1] * kStat[1])
  if (scn === "warm") {
    const nonFs = b.top["run page queries"] + b.top["build static HTML"] - exReal[0] // upper bound
    const k = Math.min(1, nonFs / (dC[1] + dK[1]))
    comps.classifyCpu = mul(dC, k)
    comps.skipLoopCpu = mul(dK, k)
  }
  const editClassify =
    scn === "edit"
      ? b.top["start query workers"] -
        b.sub["persist data for the query workers"] -
        b.sub["start query workers"]
      : 0
  if (scn === "edit") {
    const nonFs = Math.max(0, editClassify - perCall[1] * s.pages)
    comps.classifyCpu = R(Math.min(dC[0], nonFs), Math.min(dC[1], nonFs))
    // main-thread "build static HTML" after the workers: digest merge/skip bookkeeping [C]
    comps.renderTail = R(0, Math.min(dK[1], 0.8 * b.top["build static HTML"]))
  }
  // readHtml/readQueries (build/index.ts:244, :290) run after the bootstrap segment, inside 'run page
  // queries' (warm) or 'start query workers' (edit), on the main thread [M]
  if (scn !== "cold") comps.incLoad = clampR(deltaMs(inc("1 load (single)")), 0, Infinity)
  if (scn === "cold") {
    // cold classify (all dirty: currentNodeStates + queryHashes) — no TS microbench of the cold path [C]
    const seg =
      b.top["start query workers"] -
      b.sub["persist data for the query workers"] -
      b.sub["start query workers"]
    const rCpu = (cls.ts.med / 1000 - exN) / (cls.wasm.med / 1000)
    comps.classifyCpu = R(seg * 0.2 * (1 - 1 / rCpu), seg * 0.6 * (1 - 1 / rCpu))
    // worker-record merge: main-thread CPU during the worker-bound page phase → no wall effect [M][C]
    comps.merge = R(0)
  }
  // ---- save caches and state: incremental image [M]. The final persistState writes no node-index
  // snapshot: the store was persisted for the workers (cold/edit) or never got dirty (warm full sync
  // only touches nodes, LogFileDataStore.persist returns early, logfile/index.ts:1486). No upward
  // calibration to the segment: the rest of the segment is writeHtml, the writeFile and GC.
  {
    const w = inc("5 write state (single)")
    const seg = b.top["save caches and state"]
    comps.save = clampR(deltaMs(w), 0, 0.9 * seg)
  }
  // ---- persist for workers + worker index load (cold/edit) [M]
  if (scn !== "warm") {
    const p = nodeMb("persist (index snapshot")
    const img = mb("lg-columns", "5 image make", s)
    comps.persistForWorkers = clampR(
      R(deltaMs(p)[0] - img.wasm.lo / 1000, deltaMs(p)[1] - img.wasm.hi / 1000),
      0,
      0.9 * b.sub["persist data for the query workers"],
    )
    comps.workerIndexLoad = clampR(
      deltaMs(nodeMb("load index in 3 workers")),
      0,
      0.9 * b.sub["start query workers"],
    )
  }
  // ---- main-thread GC per build window [P] × share of it the crates remove [C]
  // sourcing: node-index share of the live heap (the lg-incremental state is not alive yet);
  // createPages: the window GC × the share of node decodes that col_distinct removes;
  // classify/skip: removed live share, low factor (the bench deltas already contain their own GC);
  // save: part of the window GC beyond the write bench (stringify of the QueryState JSON).
  {
    const sc = scn === "cold" ? "cold" : "warm"
    const niShare =
      sc === "cold"
        ? at(
            s,
            ...["100k", "400k"].map((k) => {
              const x = snap(k, "cold · main thread · end of createPages")
              return (x["lg-node-index"] + x["lg-node-index / lg-incremental"]) / x.heapMB
            }),
          )
        : at(
            s,
            ...["100k", "400k"].map((k) => {
              const x = snap(k, "warm · main thread · after classify")
              return x["lg-node-index"] / (x.heapMB - x["lg-incremental"])
            }),
          )
    const distShare = at(
      s,
      ...["100k", "400k"].map(
        (k) => PW[`${sc}-${k}`].main.distinctIncl / PW[`${sc}-${k}`].main.nodeAtIncl,
      ),
    )
    comps.gcSourcing = mul(mul(pwAt(s, sc, "gcSourcing"), niShare), [0.1, 0.4])
    comps.gcCreatePages = mul(mul(pwAt(s, sc, "gcCreatePages"), distShare), [0.2, 0.6])
    if (sc === "warm") {
      const f = (k, w) => {
        const x = snap(k, w)
        return (x["lg-node-index"] + x["lg-incremental"]) / x.heapMB
      }
      const frac = at(
        s,
        f("100k", "warm · main thread · after classify"),
        f("400k", "warm · main thread · after classify"),
      )
      comps.gcClassify = mul(mul(pwAt(s, "warm", "gcClassify"), frac), [0.1, 0.4])
      comps.gcSkip = mul(mul(pwAt(s, "warm", "gcSkip"), frac), [0.1, 0.4])
      comps.gcSave = mul(pwAt(s, "warm", "gcSaveRest"), [0, 0.5])
    }
  }

  // ---- workers (cold, edit): lg-columns setup + tag/list queries, node-index locate penalty [M]
  let workerSave = R(0)
  if (scn !== "warm") {
    const setup = mb("lg-columns", "1 setup (first list", s)
    const start = mb("lg-columns", "5 worker start", s)
    const tag = mb("lg-columns", "2 tag page query", s)
    const list = mb("lg-columns", "2 list page query", s)
    const loc = nodeMb("locate 100k random ids, ns/lookup (per id)")
    const editQueries = Number(
      /run page queries and build static HTML - [\d.]+s - .*?, (\d+) queries/.exec(
        fs.readFileSync(B("baseline", `logs-${s.key}`, "api-node-post-1.log"), "utf8"),
      )[1],
    )
    const queriesPerWorker = (scn === "cold" ? s.pages : editQueries) / 3
    const listPerWorker = (scn === "cold" ? s.listPages : Math.min(s.listPages, editQueries)) / 3
    // The real list/tag view bursts cost ~3x the isolated microbench (half of each burst is GC on a
    // 300-790 MB worker heap), measured per worker in the raw cold profiles [P]. Cold: the pool is the
    // per-worker burst (lo 0.85 × mean, hi mean: pages are spread over the workers), it holds the
    // engine's tag/list per-query work too, so WASM's own setup + per-query cost is charged.
    // Edit: no edit profile; lo = microbench delta, hi = the cold burst capped at 0.75 of the segment [C].
    const wasmQ = R(
      ((tag.wasm.lo * 20) / 3 + list.wasm.lo * listPerWorker) / 1e6,
      ((tag.wasm.hi * 20) / 3 + list.wasm.hi * listPerWorker) / 1e6,
    )
    const pool = at(s, mean(burst("100k")), mean(burst("400k")))
    const benchSetup = R(
      (setup.ts.med - setup.wasm.hi) / 1000,
      (setup.ts.med - start.wasm.lo) / 1000,
    )
    if (scn === "cold") {
      comps.workerColumnsSetup = R(
        pool[0] * 0.85 - setup.wasm.hi / 1000 - wasmQ[1],
        pool[1] - start.wasm.lo / 1000 - wasmQ[0],
      )
      // post-page GC: the TS index is most of the live worker heap; scavenge-dominated → small factor [C]
      const idx = at(
        s,
        ...["100k", "400k"].map((k) => {
          const x = snap(k, `cold · query worker 1 · page phase, post pages`)
          return x["lg-node-index"] / x.heapMB
        }),
      )
      const gcOut = at(
        s,
        ...["100k", "400k"].map(
          (k) =>
            mean(PW[`cold-${k}`].workers.map((w) => w.gcOutsideBursts)) * prof[`cold-${k}`].factor,
        ),
      )
      comps.workerGc = mul(mul(gcOut, idx), [0.05, 0.3])
    } else {
      comps.workerColumnsSetup = R(
        benchSetup[0],
        Math.max(
          benchSetup[1],
          Math.min(pool[1] - start.wasm.lo / 1000 - wasmQ[0], 0.75 * top["run page queries"]),
        ),
      )
      comps.workerTagList = R(
        ((tag.ts.med - tag.wasm.lo) * 20) / 3 / 1e6 +
          ((list.ts.med - list.wasm.lo) * listPerWorker) / 1e6,
        ((tag.ts.med - tag.wasm.hi) * 20) / 3 / 1e6 +
          ((list.ts.med - list.wasm.hi) * listPerWorker) / 1e6,
      )
    }
    // column positions → ids: each worker materializes the Post id array once [M]
    const mat = nodeMb("getNodeIdsByType(Post) string[] (wasm: materialize)")
    comps.workerIdMaterialize = R(
      -(mat.wasm.hi - mat.ts.med) / 1000,
      -(mat.wasm.lo - mat.ts.med) / 1000,
    )
    comps.workerLocate = R(
      ((-(loc.wasm.med - loc.ts.med) * queriesPerWorker) / 1e9) * 0.8,
      ((-(loc.wasm.med - loc.ts.med) * queriesPerWorker) / 1e9) * 1.5,
    )
    workerSave = add(
      comps.workerColumnsSetup,
      comps.workerTagList ?? R(0),
      comps.workerLocate,
      comps.workerIdMaterialize,
      comps.workerGc ?? R(0),
    )
  }

  // ---------------------------------------------------------------- assemble column A
  const V = R(
    baseline[s.key].cold.steps["build JavaScript and HTML renderer (Vite + Rolldown)"],
    b.steps["build JavaScript and HTML renderer (Vite + Rolldown)"] ?? 0,
  )
  const A = {}
  if (scn === "cold") {
    const boot = minus(
      R(top.bootstrap),
      add(
        comps.ingest,
        comps.createNodeId,
        comps.slimRows,
        comps.createPagesQueries,
        comps.gcSourcing,
        comps.gcCreatePages,
      ),
    )
    const startW = minus(
      R(top["start query workers"]),
      add(comps.classifyCpu, comps.persistForWorkers, comps.workerIndexLoad),
    )
    const floor = baseline[s.key].template.top["build static HTML"] // render-only rate, measured [M]
    const pages = clampR(minus(R(top["run page queries"]), workerSave), floor, Infinity)
    const save = minus(R(top["save caches and state"]), comps.save)
    A.parts = { boot, startW, pages, save }
    A.total = add(
      boot,
      startW,
      pages,
      R(top["build static HTML"] + top["run static queries"] + top.onPostBuild + overhead),
      save,
    )
    A.floor = floor
  } else if (scn === "warm") {
    const boot = minus(
      R(top.bootstrap),
      add(
        comps.ingest,
        comps.createNodeId,
        comps.indexLoad,
        comps.stale,
        comps.createPagesQueries,
        comps.gcSourcing,
        comps.gcCreatePages,
      ),
    )
    const C = minus(
      R(top["run page queries"]),
      add(comps.classifyCpu, comps.incLoad, comps.gcClassify),
    )
    const K = minus(R(top["build static HTML"]), add(comps.skipLoopCpu, comps.gcSkip))
    const S = minus(R(top["save caches and state"]), add(comps.save, comps.gcSave))
    A.parts = { boot, classifyOrVite: rmax(C, V), C, V, skip: K, save: S }
    WARM_SKIP_A[s.key] = K
    A.total = add(boot, rmax(C, V), K, S, R(top["run static queries"] + top.onPostBuild + overhead))
  } else {
    const boot = minus(
      R(top.bootstrap),
      add(
        comps.ingest,
        comps.createNodeId,
        comps.indexLoad,
        comps.stale,
        comps.createPagesQueries,
        comps.gcSourcing,
        comps.gcCreatePages,
      ),
    )
    const startW = minus(
      R(top["start query workers"]),
      add(
        comps.classifyCpu,
        comps.incLoad,
        comps.persistForWorkers,
        comps.workerIndexLoad,
        comps.gcClassify,
      ),
    )
    const P = clampR(
      minus(R(top["run page queries"]), workerSave),
      0.25 * top["run page queries"],
      Infinity,
    )
    const Rt = minus(R(top["build static HTML"]), add(comps.renderTail, comps.gcSkip))
    const S = minus(R(top["save caches and state"]), add(comps.save, comps.gcSave))
    const pre = add(startW, P)
    A.parts = { boot, startW, pages: P, preOrVite: rmax(pre, V), render: Rt, save: S }
    A.total = add(
      boot,
      rmax(pre, V),
      Rt,
      S,
      R(top["run static queries"] + top.onPostBuild + overhead),
    )
  }

  // ---------------------------------------------------------------- column B: A + JS-only fixes
  const fixes = {}
  // onCreatePage fast path (prod-404 only implementer): api-runner + actions self time [P][C]
  {
    const sc = scn === "cold" ? "cold" : "warm"
    const api = profAt(s, sc, "lg:node/api")
    const act = profAt(s, sc, "lg:node/actions/index")
    // createPage actions stay JS: at most half of the actions self time goes with the cascade
    fixes.onCreatePageFastPath = R(api[0] * 0.8, api[1] + act[1] * 0.5)
  }
  const Bt = {}
  if (scn === "cold") {
    // mkdir prepass: the prepass still creates the same ~2N directories somewhere; if the 64 µs/call is
    // ext4 contention on the two huge parent dirs, a serial prepass hits it too → worst case 0,
    // best 0.5 of the worker mkdir share (no prepass microbench) [P][C]
    const mk = at(
      s,
      workerShare("100k", "native/builtin:mkdir"),
      workerShare("400k", "native/builtin:mkdir"),
    )
    fixes.mkdirPrepass = R(0, mk[1] * top["run page queries"] * 0.5)
    const pages = clampR(minus(A.parts.pages, fixes.mkdirPrepass), A.floor * 0.9, Infinity)
    Bt.total = minus(add(A.total, sub2(pages, A.parts.pages)), fixes.onCreatePageFastPath)
  } else {
    // output manifest: one readdir per parent dir instead of 3N existsSync (dirs mode cost from the bench,
    // calibrated real/bench by the existsSync ratio) [M][P]
    const dirs = inc("2 classify, nothing changed (WASM: dirs")
    const manifestBench = (dirs.wasm.med - cls.wasm.med) / 1000
    const cal = R(1, exReal[1] / (3 * exN))
    const manifest = mul(R(manifestBench), cal)
    // the uniform 1/3 : 2/3 split of exReal does not fit: 2/3 of it exceeds the whole skip segment after
    // its CPU and GC. The skip loop holds at most K_A − 0.05 s of existsSync (2N calls); the range is
    // [that × 1.5 (same per-call cost in classify), exReal with the overflow in classify] [P][C]
    const kFs = Math.min((exReal[0] * 2) / 3, WARM_SKIP_A[s.key][1] - 0.05)
    const exEff = R(kFs * 1.5, exReal[1])
    const perCallEff = mul(exEff, 1 / (3 * s.pages))
    fixes.manifest = minus(exEff, manifest)
    Bt.exEff = exEff
    fixes.viteSkip = minus(V, R(0.2, 0.6)) // reuse page-ssr when the source hash is unchanged [C]
    if (scn === "warm") {
      const C = add(minus(A.parts.C, R(exEff[0] - kFs, exEff[1] - kFs)), manifest)
      const K = minus(A.parts.skip, R(kFs))
      // nothing changed: TS can skip rewriting the unchanged QueryState/HtmlState (classify knows 0 dirty) [C]
      fixes.skipUnchangedStateWrite = clampR(minus(A.parts.save, R(0.1, 0.3)), 0, Infinity)
      const S = R(0.1, 0.3)
      Bt.total = add(
        sub2(A.total, add(A.parts.classifyOrVite, A.parts.skip, A.parts.save)),
        rmax(C, R(0.2, 0.6)),
        clampR(K, 0.05, Infinity),
        S,
      )
      Bt.total = minus(Bt.total, fixes.onCreatePageFastPath)
    } else {
      const startW = add(minus(A.parts.startW, mul(perCallEff, s.pages)), manifest)
      // the workers' 2N existsSync are inside the measured 'workers busy' time (render.ms): cap there [M]
      const busyPerWorker = b.busy / 3
      const wf = mul(perCallEff, [((2 * s.pages) / 3) * 0.7, ((2 * s.pages) / 3) * 1.3])
      const workerFs = R(Math.min(wf[0], busyPerWorker), Math.min(wf[1], busyPerWorker))
      fixes.workerExistsSync = workerFs
      const P = clampR(minus(A.parts.pages, workerFs), 0.15 * top["run page queries"], Infinity)
      Bt.total = add(sub2(A.total, A.parts.preOrVite), rmax(add(startW, P), R(0.2, 0.6)))
      Bt.total = minus(Bt.total, fixes.onCreatePageFastPath)
    }
  }
  return {
    base: b.wall,
    A: A.total,
    B: Bt.total,
    comps,
    fixes,
    parts: A.parts,
    exReal,
    perCall,
    exEff: Bt.exEff,
  }
}

// ================================================================ MEMORY
function memory(s, scn) {
  const nb = (p) => mb("lg-node-index", p, s).wasm.med
  const tsNb = (p) => mb("lg-node-index", p, s).ts.med
  const W = {
    niMainIngest: nb("memory after ingest, WASM committed"),
    niMainLoaded: nb("memory of a loaded index (main), WASM committed"),
    niWorker: nb("memory of a loaded index per worker, WASM committed"),
    colMain: mb("lg-columns", "1 setup memory", s).wasm.med,
    // measured worker committed after the image load: the load copies each vector out of the read
    // buffer and linear memory never shrinks (columns.json, '5 image size' rows) [M]
    colWorker: R(
      COLS.results.find(
        (x) => x.metric.startsWith("5 image size") && Math.abs(x.n - s.pages) / s.pages < 0.01,
      ).workerCommittedMB,
    ),
    // images serialized on the main thread for the workers (node-index snapshot + columns image):
    // that committed linear memory stays from persist on [M]
    imagesMain:
      mb("lg-node-index", "index file size", s).wasm.med +
      mb("lg-columns", "5 image size", s).wasm.med,
    // ordinals → ids: every thread that maps positions to nodes materializes the Post id array
    // (~24 B sliced string + ~36 B of text per id) [C from the measured layout]
    ids: (60 * s.nodes) / 2 ** 20,
    incClassified: mb("lg-incremental", "6 memory: WASM committed after classify", s).wasm.med,
    incMerged: mb("lg-incremental", "6 memory: merged records (TS heap vs WASM committed", s).wasm
      .med,
    incMergedTs: mb("lg-incremental", "6 memory: merged records (TS heap vs WASM committed", s).ts
      .med,
    hash: 3.34,
    imageBuf: mb("lg-incremental", "state on disk (single)", s).wasm.med,
  }
  const sharedScratch = 5 // per attached worker: 2 crates × 2 MiB scratch + 1 MiB stack [C]
  const ratioBase = (k) =>
    baseline[k][scn === "edit" ? "warm" : scn].pss /
    PSS[`${k}-${scn === "edit" ? "warm" : scn}`].peak.pssMB
  const perNode = (k, v) => v / (k === "100k" ? 95227 : 380939)
  const perPage = (k, v) => v / (k === "100k" ? 100003 : 400001)
  const I = (v100, v400, unit = "node") =>
    at(
      s,
      unit === "node" ? perNode("100k", v100) : perPage("100k", v100),
      unit === "node" ? perNode("400k", v400) : perPage("400k", v400),
    ).map((x) => x * (unit === "node" ? s.nodes : s.pages))
  const iv = (v100, v400) =>
    s.key === "100k" ? v100 : s.key === "400k" ? v400 : v100 + (v400 - v100) / 3
  // V8 sizes the old generation from the live size after the last mark-compact: removing live bytes
  // also lowers the GC lag. Lower bound of the removal: committed/live instead of committed/used [M][C]
  const lagSlack = (committed, live) => R(1.04, Math.max(1.5, committed / live))
  const flatId = mul(R((88 * s.pages) / 2 ** 20), [1.0, 1.5]) // B: flat context.id (144 → 56 B/page) [M per-page][C fix]

  // per-phase new value = phase − Σ removed × slack + Σ wasm(copies)
  const phases = []
  const ph = (
    name,
    pss,
    removedMain,
    slackMain,
    removedWorker,
    slackWorker,
    addMainPriv,
    addWorkerPriv,
    nativeB = R(0),
    flat = true,
    workerRm,
  ) => {
    const rm = add(mul(removedMain, slackMain), workerRm ?? mul(removedWorker, mul(slackWorker, 3)))
    const priv = minus(add(R(pss), addMainPriv, mul(addWorkerPriv, 3)), rm)
    // shared: one copy of the images; the workers keep their scratch/stack and their JS id arrays
    const shared = minus(
      add(R(pss), addMainPriv, R(addWorkerPriv[0] > 0 ? 3 * (sharedScratch + W.ids) : 0)),
      rm,
    )
    const bPriv = minus(priv, add(nativeB, flat ? flatId : R(0)))
    phases.push({ name, pss, priv, shared, bPriv, rm })
  }
  if (scn === "cold") {
    const snapCp = (k) => snap(k, "cold · main thread · end of createPages")
    const cp = (k) =>
      snapCp(k)["lg-node-index"] +
      snapCp(k)["lg-node-index / lg-incremental"] +
      snapCp(k)["lg-columns"]
    const ni100 = snap("100k", "cold · main thread · page phase")["lg-node-index"]
    const niPage = I(ni100, snapCp("400k")["lg-node-index"] - 20) // 400k: createPages maps minus changed/appended [C]
    const wTail = (k) => {
      const x = snap(
        k,
        k === "100k"
          ? "cold · query worker 1 · end of page phase"
          : "cold · query worker 1 · end of page phase",
      )
      return [x["lg-node-index"], x["lg-columns"]]
    }
    const niW = I(wTail("100k")[0], wTail("400k")[0])
    const colTail = I(wTail("100k")[1], wTail("400k")[1])
    const slackW = (k) => {
      const t = PSS[`${k}-cold`].peak.threads
        .filter((x) => !x.main)
        .map((x) => x.committedMB / x.usedMB)
      return R(Math.min(...t), Math.max(...t))
    }
    const sW =
      s.key === "200k"
        ? R(
            Math.min(slackW("100k")[0], slackW("400k")[0]),
            Math.max(slackW("100k")[1], slackW("400k")[1]),
          )
        : slackW(s.key)
    const mainT = (k) => {
      const t = PSS[`${k}-cold`].peak.threads.find((x) => x.main)
      return t.committedMB / t.usedMB
    }
    const sMTail = R(s.key === "200k" ? Math.min(mainT("100k"), mainT("400k")) : mainT(s.key), 1.5)
    const pssAt = (name) => iv(phase("100k", "cold", name), phase("400k", "cold", name))
    const cpVite = Math.max(
      pssAt("createPages"),
      pssAt("build JavaScript and HTML renderer (Vite + Rolldown)"),
    )
    const tail = pssAt("run page queries and build static HTML")
    const plateau = iv(799, 1771) // max PSS in the first 80% of the page phase (before the list/tag tail) [M]
    const addMain = R(W.niMainIngest + W.colMain + W.hash + W.ids)
    const addMainPersist = add(addMain, R(W.imagesMain))
    const addWorker = add(R(W.niWorker + W.ids), W.colWorker)
    // createPages + Vite: main committed max (threadMax, measured in this phase) over the live heap
    const cpLag = (k) =>
      PSS[`${k}-cold`].threadMax.find((t) => t.tid === 0).maxCommittedMB / snapCp(k).heapMB
    const slackCp = lagSlack(iv(cpLag("100k"), cpLag("400k")), 1)
    // tail: per worker min(removed × its own committed/used, committed − ~56 MB fixed) [M]
    const tailCap = (k) => {
      const x = snap(k, "cold · query worker 1 · end of page phase")
      const removed = x["lg-node-index"] + x["lg-columns"]
      return PSS[`${k}-cold`].peak.threads
        .filter((t) => !t.main)
        .reduce((a, t) => a + Math.min(removed * (t.committedMB / t.usedMB), t.committedMB - 56), 0)
    }
    const tailRm = I(tailCap("100k"), tailCap("400k"))
    ph("createPages + Vite", cpVite, I(cp("100k"), cp("400k")), slackCp, R(0), R(0), addMain, R(0))
    // post pages use the id-eq path only: the columns image and the id array can load at the first
    // list/tag query (lo) or at worker start (hi) [C]
    ph(
      "page phase plateau (post pages)",
      plateau,
      add(niPage, R(W.incMergedTs * 0.5)),
      sMTail,
      niW,
      sW,
      add(addMainPersist, R(W.incMerged * 0.5)),
      R(W.niWorker, addWorker[1]),
    )
    ph(
      "page phase tail (list + tag views)",
      tail,
      add(niPage, R(W.incMergedTs)),
      sMTail,
      add(niW, colTail),
      sW,
      add(addMainPersist, R(W.incMerged)),
      addWorker,
      R(0),
      true,
      R(tailRm[0] * 0.95, tailRm[1]),
    )
    ph(
      "finalize",
      pssAt("finalize: writeHtml/writeQueries state + onPostBuild"),
      add(niPage, R(W.incMergedTs)),
      R(1, 1.3),
      R(0),
      R(0),
      add(addMainPersist, R(W.incMerged)),
      R(0),
    )
  } else {
    const k4 = "400k"
    const pssAt = (name) => iv(phase("100k", "warm", name), phase(k4, "warm", name))
    const niM = I(
      snap("100k", "warm · main thread · after classify")["lg-node-index"],
      snap(k4, "warm · main thread · after classify")["lg-node-index"],
    )
    const incC = I(
      snap("100k", "warm · main thread · after classify")["lg-incremental"],
      snap(k4, "warm · main thread · after classify")["lg-incremental"],
      "page",
    )
    const incW = I(
      snap("100k", "warm · main thread · finalize")["lg-incremental"],
      snap(k4, "warm · main thread · end of build static HTML")["lg-incremental"],
      "page",
    )
    const colCp = I(
      snap("100k", "cold · main thread · end of createPages")["lg-columns"],
      snap(k4, "cold · main thread · end of createPages")["lg-columns"],
    )
    // writeQueryState JSON string: 142 MB measured at 100k (1,490 B/page); 400k: per-page ×N .. used-heap jump [M][C]
    // MiB throughout; one string in large-object space: committed ≈ its size → slack 1.0 [M][C]
    const json =
      s.key === "100k"
        ? R(142)
        : s.key === "400k"
          ? R((1490 * 400001) / 2 ** 20, 1283 - 667)
          : R((1490 * 200001) / 2 ** 20, 142 * 2)
    const sM = R(1.05, 1.5)
    // GC-lag lower bound: main heap ≈ min(threadMax committed, phase − native) over the live heap after
    // classify; native = Vite's (modelled, viteNative hi) + ~100/300 MB of code and buffers [M][C]
    const tMax = iv(
      PSS["100k-warm"].threadMax[0].maxCommittedMB,
      PSS["400k-warm"].threadMax[0].maxCommittedMB,
    )
    const liveW = iv(
      snap("100k", "warm · main thread · after classify").heapMB,
      snap(k4, "warm · main thread · after classify").heapMB,
    )
    const addM = R(W.niMainLoaded + W.colMain + W.hash + W.ids)
    const addMI = R(W.niMainLoaded + W.colMain + W.hash + W.ids + W.incClassified)
    // B: skipping Vite removes its native growth (400k: 360 → 770–930 MB; 100k scaled) [M 400k][C 100k/200k]
    const viteNative = at(s, 100, 410).map((x, i) => (i ? x * 1.4 : x))
    const nonHeap = (afterVite) => (afterVite ? viteNative[1] : 0) + iv(100, 300)
    const sLag = (pss, afterVite) => lagSlack(Math.min(tMax, pss - nonHeap(afterVite)), liveW)
    const phasesWarm = () => {
      ph(
        "createPages",
        pssAt("createPages"),
        add(niM, colCp),
        sM,
        R(0),
        R(0),
        addM,
        R(0),
        R(0),
        true,
      )
      ph(
        "classify",
        pssAt("run page queries"),
        add(niM, incC),
        sLag(pssAt("run page queries"), true),
        R(0),
        R(0),
        addMI,
        R(0),
        viteNative,
      )
      ph(
        "skip loop",
        pssAt("build static HTML for pages"),
        add(niM, incW),
        sLag(pssAt("build static HTML for pages"), true),
        R(0),
        R(0),
        addMI,
        R(0),
        viteNative,
      )
      ph(
        "finalize (state writes)",
        pssAt("finalize: writeHtml/writeQueries state + onPostBuild"),
        add(mul(add(niM, incW), sM), json),
        R(1),
        R(0),
        R(0),
        add(addMI, R(W.imageBuf)),
        R(0),
        viteNative,
      )
    }
    if (scn === "warm") phasesWarm()
    else {
      // one post edited: no PSS timeline [C]. The warm phases (same main thread work) apply as they are;
      // the extra worker phase (19k list queries + 20 tag queries build list/tag views in each
      // worker) is what lifts the edit peak above the warm one. Its PSS in timeline units is
      // edit_peak / (baseline/timeline ratio of warm); the workers' share X is that minus the warm
      // classify level, and only X minus the workers' fixed part (code + index, ~60 MB committed
      // each) can be view memory that lg-columns removes.
      phasesWarm()
      const wT = (k) => {
        const x = snap(k, "cold · query worker 1 · end of page phase")
        return [x["lg-node-index"], x["lg-columns"]]
      }
      const niW = I(wT("100k")[0], wT("400k")[0])
      const colTail = I(wT("100k")[1], wT("400k")[1])
      const rw = s.key === "200k" ? (ratioBase("100k") + ratioBase("400k")) / 2 : ratioBase(s.key)
      const pssWp = baseline[s.key].edit.pss / rw
      const X = Math.max(0, pssWp - pssAt("run page queries"))
      const viewsRemovable = clampR(
        mul(add(niW, colTail), mul(R(1.23, 1.76), 3)),
        0,
        Math.max(0, X - 3 * 60),
      )
      const rmMain = mul(add(niM, incC), sM)
      const newWp = minus(
        add(R(pssWp), addMI, R(W.imagesMain), mul(add(R(W.niWorker + W.ids), W.colWorker), 3)),
        add(rmMain, viewsRemovable),
      )
      const newWpShared = minus(
        add(R(pssWp), addMI, R(W.imagesMain), R(3 * (sharedScratch + W.ids))),
        add(rmMain, viewsRemovable),
      )
      phases.push({
        name: `worker phase (list/tag views; workers' share ${f1(X)} MB)`,
        pss: pssWp,
        priv: newWp,
        shared: newWpShared,
        bPriv: minus(newWp, add(viteNative, flatId)),
        rm: add(rmMain, viewsRemovable),
      })
    }
  }
  const r =
    scn === "edit"
      ? s.key === "200k"
        ? R(ratioBase("100k"), ratioBase("400k"))
        : R(ratioBase(s.key))
      : s.key === "200k"
        ? R(ratioBase("100k"), ratioBase("400k"))
        : R(ratioBase(s.key))
  const peakOf = (key) => rmax(...phases.map((p) => p[key]))
  // timeline peaks → baseline-run peaks (runs vary ±10–20%): scale by baseline/timeline, keep both ends
  // both ends kept: lo = the smaller of scaled/unscaled, hi = the larger of scaled/unscaled
  const toBase = (x) => R(Math.min(x[0] * r[0], x[0]), Math.max(x[1] * r[1], x[1] * r[0], x[1]))
  return {
    base: baseline[s.key][scn].pss,
    timelinePeak: rmax(...phases.map((p) => R(p.pss))),
    A: toBase(peakOf("priv")),
    Ashared: toBase(peakOf("shared")),
    B: toBase(peakOf("bPriv")),
    phases,
    W,
  }
}

// ================================================================ REPORT
const scnLabel = { cold: "cold", warm: "warm", edit: "one-post-edited" }
const rows = []
for (const s of SCALES)
  for (const scn of ["cold", "warm", "edit"]) {
    const sp = speed(s, scn)
    const me = memory(s, scn)
    rows.push({ s, scn, sp, me })
  }

const out = []
const p = (x = "") => out.push(x)
p("# Estimate: API builds with the Rust/WASM crates (A) and A + JS-only fixes (B)")
p("ranges are [best, worst]; seconds of wall time; MB of peak PSS of the whole build process")
p()
p(
  "| pages | scenario | baseline s | A: Rust only s | A speedup | B: A + JS fixes s | B speedup | baseline peak PSS | A private PSS | A shared PSS | B PSS |",
)
p("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
for (const { s, scn, sp, me } of rows) {
  const spd = (t) => `${(sp.base / t[1]).toFixed(2)}–${(sp.base / t[0]).toFixed(2)}×`
  p(
    `| ${s.pages.toLocaleString("en")} | ${scnLabel[scn]} | ${sp.base} | ${fr(sp.A)} | ${spd(sp.A)} | ${fr(sp.B)} | ${spd(sp.B)} | ${me.base} | ${fr(me.A)} | ${fr(me.Ashared)} | ${fr(me.B)} |`,
  )
}
p()
p(
  "B fixes are not additive (the manifest and the Vite skip shorten the same max(classify, Vite) window): their joint effect is A − B.",
)
for (const { s, scn, sp } of rows)
  p(
    `- ${s.key} ${scnLabel[scn]}: A − B = ${f1(sp.A[0] - sp.B[0])} s at the best ends, ${f1(sp.A[1] - sp.B[1])} s at the worst ends; the JS fixes give ${f1((100 * (sp.A[0] - sp.B[0])) / (sp.base - sp.B[0]))} % / ${f1((100 * (sp.A[1] - sp.B[1])) / (sp.base - sp.B[1]))} % of the total B gain`,
  )
p()
p("## Time saved per component (seconds of wall, [low, high] saving; negative = slower)")
const compNames = [...new Set(rows.flatMap((r) => Object.keys(r.sp.comps)))]
p(`| component | ${rows.map((r) => `${r.s.key} ${r.scn}`).join(" | ")} |`)
p(`|---|${rows.map(() => "---:").join("|")}|`)
for (const c of compNames)
  p(`| ${c} | ${rows.map((r) => (r.sp.comps[c] ? fr(r.sp.comps[c]) : "–")).join(" | ")} |`)
const fixNames = [...new Set(rows.flatMap((r) => Object.keys(r.sp.fixes)))]
for (const c of fixNames)
  p(`| B: ${c} | ${rows.map((r) => (r.sp.fixes[c] ? fr(r.sp.fixes[c]) : "–")).join(" | ")} |`)
p()
p("## Memory phases (MB): phase PSS → A private / A shared / B")
for (const { s, scn, me } of rows) {
  p(`### ${s.key} ${scnLabel[scn]} (baseline peak ${me.base} MB)`)
  for (const ph of me.phases)
    p(
      `- ${ph.name}: ${f1(ph.pss)} → A ${fr(ph.priv)} | shared ${fr(ph.shared)} | B ${fr(ph.bPriv)} (JS removed × slack ${fr(ph.rm)})`,
    )
}
p()
p("## Real existsSync cost (warm profile share × baseline segments)")
for (const s of SCALES) {
  const r = rows.find((x) => x.s === s && x.scn === "warm")
  p(
    `- ${s.key}: 3N existsSync, profile share ${fr(r.sp.exReal)} s (${fr(r.sp.perCall.map((x) => x * 1e6))} µs/call); bounded by the skip segment: ${fr(r.sp.exEff)} s`,
  )
}
p()
p("## Amdahl floors (measured segments that no crate touches)")
for (const s of SCALES) {
  const c = baseline[s.key].cold
  const t = baseline[s.key].template
  const w = baseline[s.key].warm
  const fetched = (sc) =>
    Number(
      /Fetched \d+ posts .* in ([\d.]+)s/.exec(
        fs.readFileSync(B("baseline", `logs-${s.key}`, `api-node-${sc}-1.log`), "utf8"),
      )[1],
    )
  const P = c.top["run page queries"]
  const floor = t.top["build static HTML"]
  const ceilCold = c.wall - (P - floor)
  p(
    `- ${s.key} cold: page phase ${P} s vs render-only (template edit) ${floor} s → the gap (queries + first-time mkdir of the output dirs) bounds the page phase at ≤ ${(P / floor).toFixed(2)}×, the build ≤ ${(c.wall / ceilCold).toFixed(2)}× (${f1(ceilCold)} s). The crates reach only the list/tag view setup in that gap; worker fs (mkdir+open+close+write, ~31% of worker time) and React SSR stay JS.`,
  )
  p(
    `- ${s.key} warm: API fetch ${fetched("warm")} s (full sync) + Vite ${baseline[s.key].cold.steps["build JavaScript and HTML renderer (Vite + Rolldown)"]}–${w.steps["build JavaScript and HTML renderer (Vite + Rolldown)"]} s + createPages ${w.steps.createPages} s (onCreatePage cascade, graphql-js, createPage actions: JS) are outside the crates.`,
  )
}
console.log(out.join("\n"))
if (jsonOut)
  fs.writeFileSync(
    jsonOut,
    JSON.stringify(
      rows.map(({ s, scn, sp, me }) => ({
        pages: s.pages,
        scenario: scnLabel[scn],
        baseline: { s: sp.base, pss: me.base },
        A: { s: sp.A, pss: me.A, pssShared: me.Ashared },
        B: { s: sp.B, pss: me.B },
        components: sp.comps,
        fixes: sp.fixes,
        phases: me.phases,
      })),
      null,
      1,
    ),
  )
