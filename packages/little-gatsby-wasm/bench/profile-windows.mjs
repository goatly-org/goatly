// Derives time-windowed numbers from the raw baseline .cpuprofile files that the aggregated
// profiles/*.txt (module self time per thread) cannot give, and writes results/profile-windows.json
// for estimate.mjs:
//   main thread: GC per build window (sourcing | createPages | classify | skip loop | save+rest),
//                inclusive CPU of the createPages `distinct` resolver (reads + decodes every Post)
//                and of all `nodeAt` resolutions (allPost + distinct),
//   workers (cold): the list/tag whole-type view bursts (slimSetOf/lazyViews/sortOrder/
//                computeLazyQueryIds/listCandidates/scanNodes frames) and the GC inside those
//                1-s buckets, plus the background GC rate and the GC outside the bursts.
// Reads profiles only (no build, no bench). The raw profiles are the API builds of
// bench/baseline/profiles/*.build.log (examples/benchmark-api only).
//
//   node packages/little-gatsby-wasm/bench/profile-windows.mjs --dir <dir with profile/, profile-warm/,
//        profile-400k-cold/, profile-400k-warm/ (each: CPU.*.cpuprofile + build.log)>
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const dir = argv.includes("--dir") ? argv[argv.indexOf("--dir") + 1] : undefined
if (!dir) throw new Error("--dir <raw cpuprofile root> is required")

const RUNS = {
  "cold-100k": "profile",
  "warm-100k": "profile-warm",
  "cold-400k": "profile-400k-cold",
  "warm-400k": "profile-400k-warm",
}
const SETUP = /slimSetOf|lazyViews|sortOrder|computeLazyQueryIds|listCandidates|scanNodes/

function load(file) {
  const p = JSON.parse(fs.readFileSync(file, "utf8"))
  const byId = new Map(p.nodes.map((n) => [n.id, n]))
  const parent = new Map()
  for (const n of p.nodes) for (const c of n.children || []) parent.set(c, n.id)
  /** memoized predicate over the stack of a node */
  const stackHas = (pred) => {
    const memo = new Map()
    return (id0) => {
      if (memo.has(id0)) return memo.get(id0)
      let id = id0
      let r = false
      while (id !== undefined) {
        if (pred(byId.get(id).callFrame)) {
          r = true
          break
        }
        id = parent.get(id)
      }
      memo.set(id0, r)
      return r
    }
  }
  const samples = []
  let t = 0
  for (let i = 0; i < p.samples.length; i++) {
    const dt = (p.timeDeltas[i] || 0) / 1e6
    t += dt
    samples.push({ t, dt, id: p.samples[i], fn: byId.get(p.samples[i]).callFrame.functionName })
  }
  return { samples, stackHas, end: t }
}

const segOf = (log, name) =>
  Number(new RegExp(`[├└]─ ${name}\\s{2,}([\\d.]+)s`).exec(log)?.[1] ?? 0)
const r2 = (x) => Math.round(x * 1000) / 1000
const out = {}
for (const [key, sub] of Object.entries(RUNS)) {
  const d = path.join(dir, sub)
  const files = fs.readdirSync(d).filter((f) => f.endsWith(".cpuprofile"))
  const log = fs.readFileSync(path.join(d, "build.log"), "utf8")
  // main = the largest *.0.001 profile (the other one is the bin wrapper); workers = *.{1,2,3}.00x
  const mainFile = files
    .filter((f) => /\.0\.001\.cpuprofile$/.test(f))
    .sort((a, b) => fs.statSync(path.join(d, b)).size - fs.statSync(path.join(d, a)).size)[0]
  const m = load(path.join(d, mainFile))
  const inCp = m.stackHas((cf) => cf.functionName === "createPages" && /gatsby-node/.test(cf.url))
  const inDistinct = m.stackHas((cf) => cf.functionName === "distinct" && /resolvers/.test(cf.url))
  const inNodeAt = m.stackHas((cf) => cf.functionName === "nodeAt")
  let first = Infinity
  let last = 0
  let distinctIncl = 0
  let nodeAtIncl = 0
  for (const s of m.samples) {
    if (inCp(s.id)) {
      first = Math.min(first, s.t)
      last = s.t
    }
    if (inDistinct(s.id)) distinctIncl += s.dt
    if (inNodeAt(s.id)) nodeAtIncl += s.dt
  }
  const c1 = last + segOf(log, "run page queries") + segOf(log, "wait for JavaScript bundles")
  const c2 = c1 + segOf(log, "build static HTML")
  const cuts = [first, last, c1, c2]
  const gc = [0, 0, 0, 0, 0]
  for (const s of m.samples) {
    if (s.fn !== "(garbage collector)") continue
    let k = cuts.findIndex((c) => s.t < c)
    if (k < 0) k = 4
    gc[k] += s.dt
  }
  const e = {
    main: {
      windows: cuts.map(r2),
      gcSourcing: r2(gc[0]),
      gcCreatePages: r2(gc[1]),
      gcClassify: r2(gc[2]),
      gcSkip: r2(gc[3]),
      gcSaveRest: r2(gc[4]),
      gcTotal: r2(gc.reduce((a, x) => a + x, 0)),
      distinctIncl: r2(distinctIncl),
      nodeAtIncl: r2(nodeAtIncl),
    },
  }
  if (key.startsWith("cold")) {
    e.workers = []
    for (const f of files.filter((x) => /\.[123]\.00\d\.cpuprofile$/.test(x)).sort()) {
      const w = load(path.join(d, f))
      const inSetup = w.stackHas((cf) => SETUP.test(cf.functionName))
      const buckets = new Map()
      for (const s of w.samples) {
        const k = Math.floor(s.t)
        const b = buckets.get(k) ?? { setup: 0, gc: 0, idle: 0, other: 0 }
        if (s.fn === "(garbage collector)") b.gc += s.dt
        else if (s.fn === "(idle)") b.idle += s.dt
        else if (inSetup(s.id)) b.setup += s.dt
        else b.other += s.dt
        buckets.set(k, b)
      }
      let setup = 0,
        gcIn = 0,
        otherIn = 0,
        n = 0,
        gcOut = 0,
        nOut = 0
      for (const b of buckets.values()) {
        if (b.setup > 0.05) {
          setup += b.setup
          gcIn += b.gc
          otherIn += b.other
          n++
        } else {
          gcOut += b.gc
          nOut++
        }
      }
      e.workers.push({
        file: f,
        end: r2(w.end),
        burstBuckets: n,
        setup: r2(setup),
        gcInBursts: r2(gcIn),
        otherInBursts: r2(otherIn),
        gcOutsideBursts: r2(gcOut),
        gcRateOutside: r2(gcOut / nOut),
      })
    }
  }
  out[key] = e
  console.log(key, JSON.stringify(e))
}
fs.writeFileSync(path.join(here, "results", "profile-windows.json"), JSON.stringify(out, null, 1))
