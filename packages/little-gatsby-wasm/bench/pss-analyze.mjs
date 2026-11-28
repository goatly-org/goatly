#!/usr/bin/env node
// Analysis of a pss-timeline.mjs run (also usable alone to re-analyse a result file):
//   node pss-analyze.mjs results/pss-<label>.json
// Phases: a sample belongs to the step that finishes next ("success <step>" is printed when a step
// ends; a step's own duration can be 0 s while the work is in a parent span, e.g. the warm
// classify), the time after "Done building" is "(exit)". Steps whose [end - duration, end] interval
// contains the sample are listed as `running` (Vite runs concurrently with the page queries).
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const mb = (kb) => Math.round(kb / 1024)
const MB = (b) => Math.round(b / 1048576)

export function probeSeries(dir) {
  const series = new Map()
  if (!fs.existsSync(dir)) return series
  for (const f of fs.readdirSync(dir)) {
    const m = /^heap-(\d+)-(\d+)\.jsonl$/.exec(f)
    if (!m) continue
    const rows = fs
      .readFileSync(path.join(dir, f), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    if (rows.length) series.set(`${m[1]}-${m[2]}`, { pid: +m[1], tid: +m[2], rows })
  }
  return series
}
export function buildPid(series) {
  let best,
    max = -1
  for (const s of series.values())
    for (const r of s.rows) if (r.used > max) ((max = r.used), (best = s.pid))
  return best
}

export function analyze(raw) {
  const { lines, samples, t0, wallS, probeDir } = raw
  const wall = wallS * 1000
  const steps = []
  for (const { t, text } of lines) {
    if (/^\s/.test(text)) continue
    const m = /^success (.+?) - ([\d.]+)s(?: - (.*))?$/.exec(text.trim())
    if (!m) continue
    steps.push({
      name: /^Done building/.test(m[1])
        ? "save caches and state (until Done building)"
        : m[1] === "onPostBuild"
          ? "finalize: writeHtml/writeQueries state + onPostBuild"
          : m[1],
      end: t,
      seconds: Number(m[2]),
      start: Math.max(0, t - Number(m[2]) * 1000),
      detail: m[3],
    })
  }
  const breakdown = lines.filter((l) => /^\s+[├└]─ /.test(l.text)).map((l) => l.text.trim())
  const phaseOf = (t) => steps.find((s) => s.end >= t)?.name ?? "(exit)"
  const runningAt = (t) =>
    steps.filter((s) => s.seconds >= 1 && t >= s.start && t <= s.end).map((s) => s.name)
  for (const s of samples) s.phase = phaseOf(s.t)
  const peak = samples.reduce((a, b) => (b.pss > a.pss ? b : a), samples[0])
  const perPhase = {}
  for (const s of samples) {
    const p = (perPhase[s.phase] ??= { maxPssMB: 0, samples: 0, fromS: s.t / 1000 })
    p.samples++
    p.toS = s.t / 1000
    if (mb(s.pss) > p.maxPssMB)
      Object.assign(p, { maxPssMB: mb(s.pss), atS: s.t / 1000, pssAnonMB: mb(s.pssAnon) })
  }
  const series = probeSeries(probeDir)
  const pid = buildPid(series)
  const near = (rows, ts) => {
    let n
    for (const r of rows) if (!n || Math.abs(r.ts - ts) < Math.abs(n.ts - ts)) n = r
    return n && Math.abs(n.ts - ts) <= 3000 ? n : undefined
  }
  const threadsAt = (t) => {
    const out = []
    for (const s of series.values()) {
      if (s.pid !== pid) continue
      const r = near(s.rows, t0 + t)
      if (r)
        out.push({
          tid: s.tid,
          main: r.main,
          ageS: (r.ts - t0 - t) / 1000,
          usedMB: MB(r.used),
          committedMB: MB(r.total),
          externalMB: MB(r.ext),
          mallocedMB: MB(r.malloced),
          ...(r.ab != null ? { arrayBuffersMB: MB(r.ab) } : {}),
        })
    }
    return out.sort((a, b) => a.tid - b.tid)
  }
  const threadMax = []
  for (const s of series.values()) {
    if (s.pid !== pid) continue
    const top = s.rows.reduce((a, b) => (b.total > a.total ? b : a))
    const topUsed = s.rows.reduce((a, b) => (b.used > a.used ? b : a))
    threadMax.push({
      tid: s.tid,
      maxCommittedMB: MB(top.total),
      atS: (top.ts - t0) / 1000,
      phase: phaseOf(top.ts - t0),
      maxUsedMB: MB(topUsed.used),
      usedAtS: (topUsed.ts - t0) / 1000,
      fromS: (s.rows[0].ts - t0) / 1000,
      toS: (s.rows.at(-1).ts - t0) / 1000,
    })
  }
  threadMax.sort((a, b) => a.tid - b.tid)
  // GC trace: largest heap before a GC per isolate (catches peaks while a thread blocks its loop)
  let gcIsolates = raw.gcIsolates
  if (raw.gc?.length) {
    const iso = new Map()
    for (const g of raw.gc) {
      if (g.pid !== pid) continue
      const s = iso.get(g.isolate) ?? {
        isolate: g.isolate,
        firstS: g.t / 1000,
        count: 0,
        scavenges: 0,
        markCompacts: 0,
        maxBeforeMB: 0,
        maxCommittedMB: 0,
      }
      s.count++
      if (/Scavenge/.test(g.kind)) s.scavenges++
      if (/Mark/.test(g.kind)) s.markCompacts++
      if (g.before > s.maxBeforeMB)
        Object.assign(s, {
          maxBeforeMB: Math.round(g.before),
          maxBeforeAtS: g.t / 1000,
          maxBeforePhase: phaseOf(g.t),
        })
      s.maxCommittedMB = Math.max(s.maxCommittedMB, Math.round(g.committed))
      iso.set(g.isolate, s)
    }
    gcIsolates = [...iso.values()].sort((a, b) => a.firstS - b.firstS)
    gcIsolates.forEach((g, i) => (g.thread = i === 0 ? "main" : `worker ${i}`))
  }
  const snapshots = fs.existsSync(probeDir)
    ? fs
        .readdirSync(probeDir)
        .filter((f) => f.endsWith(".done"))
        .map((f) => {
          const d = JSON.parse(fs.readFileSync(path.join(probeDir, f), "utf8"))
          let sizeMB
          try {
            sizeMB = MB(fs.statSync(d.path).size)
          } catch {}
          return {
            ...d,
            startS: (d.start - t0) / 1000,
            tookS: (d.end - d.start) / 1000,
            phase: phaseOf(d.start - t0),
            sizeMB,
          }
        })
    : []
  const { gc, ...rest } = raw
  return {
    ...rest,
    peak: {
      pssMB: mb(peak.pss),
      rssMB: mb(peak.rss),
      pssAnonMB: mb(peak.pssAnon),
      pssFileMB: mb(peak.pssFile),
      atS: peak.t / 1000,
      phase: peak.phase,
      running: runningAt(peak.t),
      threads: threadsAt(peak.t),
    },
    threadMax,
    gcIsolates,
    perPhase,
    steps,
    breakdown,
    snapshots,
    gcCount: gc?.length ?? 0,
  }
}

export function printSummary(r) {
  console.log(
    `\n[pss-timeline] ${r.label}: exit ${r.exit.code ?? r.exit.signal}, wall ${r.wallS.toFixed(1)} s`,
  )
  console.log(
    `  peak PSS ${r.peak.pssMB} MB (anon ${r.peak.pssAnonMB}, file ${r.peak.pssFileMB}) at ${r.peak.atS} s in "${r.peak.phase}" (running: ${r.peak.running.join(", ")})`,
  )
  for (const th of r.peak.threads)
    console.log(
      `    thread ${th.tid}${th.main ? " (main)" : ""}: heap used ${th.usedMB} MB, committed ${th.committedMB} MB, external ${th.externalMB} MB (sample ${th.ageS}s off)`,
    )
  console.log("  per phase (max PSS MB):")
  for (const [k, v] of Object.entries(r.perPhase))
    console.log(`    ${String(v.maxPssMB).padStart(6)}  ${k}  [${v.fromS}-${v.toS}s]`)
  console.log(
    "  per thread max heap committed:",
    r.threadMax.map((t) => `${t.tid}:${t.maxCommittedMB}MB@${t.atS}s`).join(" "),
  )
  if (r.gcIsolates)
    console.log(
      "  GC max heap before GC:",
      r.gcIsolates
        .map(
          (g) =>
            `${g.thread ?? g.isolate}:${g.maxBeforeMB}MB@${g.maxBeforeAtS}s(${g.maxBeforePhase})`,
        )
        .join(" "),
    )
  if (r.snapshots.length)
    console.log(
      "  snapshots:",
      r.snapshots.map((s) => `${s.path} (${s.sizeMB} MB, ${s.phase}, ${s.tookS}s)`).join(", "),
    )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]
  const r = analyze(JSON.parse(fs.readFileSync(file, "utf8")))
  fs.writeFileSync(file, JSON.stringify(r, null, 1))
  printSummary(r)
}
