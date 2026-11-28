#!/usr/bin/env node
// Prints a coarse timeline (every --step s) of a pss-timeline.mjs result: process-tree PSS, phase,
// and per-thread V8 heap (used/committed) from the probe files.  node pss-report.mjs <pss-x.json> [--step 5]
import fs from "node:fs"
import path from "node:path"
const file = process.argv[2]
const step = Number(process.argv[process.argv.indexOf("--step") + 1] || 5) * 1000
const r = JSON.parse(fs.readFileSync(file, "utf8"))
const series = new Map()
for (const f of fs.readdirSync(r.probeDir)) {
  const m = /^heap-(\d+)-(\d+)\.jsonl$/.exec(f)
  if (m)
    series.set(
      f,
      fs
        .readFileSync(path.join(r.probeDir, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    )
}
let pid,
  max = 0
for (const rows of series.values())
  for (const x of rows) if (x.used > max) ((max = x.used), (pid = x.pid))
const t0 = Math.min(...[...series.values()].map((rows) => rows[0].ts)) // ≈ start (+ node boot)
const startTs = r.samples.length ? undefined : 0
const threads = [...series.values()]
  .filter((rows) => rows[0].pid === pid)
  .sort((a, b) => a[0].tid - b[0].tid)
// sample t is relative to the sampler start; probe ts are epoch: align on wall end
const wallEnd = Math.max(...threads.map((rows) => rows.at(-1).ts))
const tBase = wallEnd - r.wallS * 1000 // approx sampler start
const M = (b) => Math.round(b / 1048576)
console.log(
  `t(s)   PSS(MB) anon  ${threads.map((x) => `thr${x[0].tid} used/comm`).join("  ")}  phase`,
)
for (let t = 0; t <= r.wallS * 1000; t += step) {
  const s = r.samples.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a))
  const cols = threads.map((rows) => {
    const x = rows.reduce((a, b) =>
      Math.abs(b.ts - tBase - t) < Math.abs(a.ts - tBase - t) ? b : a,
    )
    return Math.abs(x.ts - tBase - t) > 2000
      ? "      -      "
      : `${String(M(x.used)).padStart(5)}/${String(M(x.total)).padEnd(5)}`
  })
  console.log(
    `${(t / 1000).toFixed(0).padStart(4)}  ${String(Math.round(s.pss / 1024)).padStart(6)} ${String(Math.round(s.pssAnon / 1024)).padStart(5)}  ${cols.join("  ")}    ${s.phase}`,
  )
}
