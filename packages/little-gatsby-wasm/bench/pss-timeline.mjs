#!/usr/bin/env node
// PSS timeline of a build (Linux): spawns the command, samples /proc/<pid>/smaps_rollup of the whole
// process tree every --interval ms (worker threads are inside the process), timestamps every line
// the build prints, and maps the samples to the build's phases ("success <step> - <s>s" lines give
// each step's end and duration). With heap-probe.mjs preloaded (always, via NODE_OPTIONS) every
// thread also logs its own V8 heap statistics, so the peak can be split between the main thread
// and the query workers. Optionally --trace-gc is passed to V8 (per-isolate GC lines).
//
//   node pss-timeline.mjs --label api-100k-cold [--interval 250] [--trace-gc]
//        [--snap '<regex>|<delayMs>|main,workers'] [--out dir] [--probe dir] -- <command> [args...]
//
//   --snap   when a build output line matches <regex>, wait <delayMs> and ask the main thread
//            and/or every worker thread for a heap snapshot (written into the --probe dir)
//   --snap-heap 'workers|250'  ask for the snapshots once a (worker) thread's heap use reaches 250 MB
//   --probe  directory for the probe files and heap snapshots (default: a fresh one in $TMPDIR)
//
// Writes <out>/pss-<label>.json (default out: bench/results) and prints a summary.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { analyze, printSummary } from "./pss-analyze.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const sep = argv.indexOf("--")
if (sep === -1) {
  console.error("usage: node pss-timeline.mjs --label name [options] -- <command> [args...]")
  process.exit(2)
}
const opts = argv.slice(0, sep)
const [cmd, ...cmdArgs] = argv.slice(sep + 1)
const opt = (name, fallback) => {
  const i = opts.indexOf(name)
  return i === -1 ? fallback : opts[i + 1]
}
const label = opt("--label", "build")
const interval = Number(opt("--interval", 250))
const outDir = opt("--out", path.join(here, "results"))
const probeDir = opt("--probe", fs.mkdtempSync(path.join(os.tmpdir(), "lg-probe-")))
const traceGc = opts.includes("--trace-gc")
const snaps = opts.flatMap((o, k) =>
  o === "--snap" ? [{ spec: opts[k + 1], state: "armed" }] : [],
)
fs.mkdirSync(probeDir, { recursive: true })
for (const f of fs.readdirSync(probeDir))
  if (/^heap-|^snap-.*(done)?$/.test(f) && !f.endsWith(".heapsnapshot"))
    fs.rmSync(path.join(probeDir, f))

// ---- /proc ----------------------------------------------------------------------------------------
function rollup(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
    const get = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0)
    return { rss: get("Rss"), pss: get("Pss"), pssAnon: get("Pss_Anon"), pssFile: get("Pss_File") }
  } catch {
    return undefined
  }
}
function threads(pid) {
  try {
    return Number(/^Threads:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))[1])
  } catch {
    return 0
  }
}
function descendants(root) {
  const children = new Map()
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8")
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
      if (!children.has(ppid)) children.set(ppid, [])
      children.get(ppid).push(Number(entry))
    } catch {}
  }
  const out = [root]
  for (let i = 0; i < out.length; i++) out.push(...(children.get(out[i]) ?? []))
  return out
}

// ---- run --------------------------------------------------------------------------------------------
const probe = path.join(here, "heap-probe.mjs")
// (--trace-gc is not allowed in NODE_OPTIONS: it goes to the node arguments, which the bin wrapper
// passes on when it restarts node; V8 flags are per process, so worker isolates log, too)
if (traceGc && path.basename(cmd).startsWith("node")) cmdArgs.unshift("--trace-gc")
const nodeOptions = [process.env.NODE_OPTIONS, `--import=${probe}`].filter(Boolean).join(" ")
const t0 = Date.now()
const child = spawn(cmd, cmdArgs, {
  env: {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    LG_PROBE_DIR: probeDir,
    LG_PROBE_MS: String(interval),
  },
  stdio: ["ignore", "pipe", "pipe"],
})
const lines = [] // { t, text }
const gc = [] // { t, pid, isolate, kind, before, after, committedAfter }
const snapRequests = []
// --snap-heap 'workers|250': snapshot when a worker thread's heap use passes 250 MB (once)
const snapHeap = opt("--snap-heap")?.split("|")
let snapHeapDone = !snapHeap
function checkHeapTrigger() {
  if (snapHeapDone) return
  const [which, limitMb] = snapHeap
  const series = probeSeries()
  const pid = buildPid(series)
  for (const s of series.values()) {
    if (s.pid !== pid) continue
    const isMain = s.tid === 0
    if (isMain !== which.includes("main") && !(which.includes("workers") && !isMain)) continue
    if (s.rows.at(-1).used / 1048576 >= Number(limitMb)) {
      snapHeapDone = true
      onLine(
        `[pss-timeline] thread ${s.tid} heap ${Math.round(s.rows.at(-1).used / 1048576)} MB >= ${limitMb} MB`,
      )
      requestSnapshots(which.split(","))
      return
    }
  }
}
function onLine(text) {
  const t = Date.now() - t0
  // [pid:0xisolate]   1234 ms: Scavenge 12.3 (14.1) -> 11.9 (15.1) MB, ...
  const g =
    /^\[(\d+):(0x[0-9a-f]+)\]\s+\d+ ms: ([\w-]+(?: \([^)]*\))?)[^\d]*([\d.]+) \(([\d.]+)\) -> ([\d.]+) \(([\d.]+)\) MB/.exec(
      text,
    )
  if (g) {
    gc.push({
      t,
      pid: +g[1],
      isolate: g[2],
      kind: g[3].split(" ")[0],
      before: +g[4],
      after: +g[6],
      committed: +g[7],
    })
    return
  }
  // eslint-disable-next-line no-control-regex
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
  lines.push({ t, text })
  process.stdout.write(`${(t / 1000).toFixed(2).padStart(8)} ${text}\n`)
  for (const snap of snaps) {
    if (snap.state !== "armed") continue
    const [re, delay = "0", which = "main"] = snap.spec.split("|")
    if (new RegExp(re).test(text)) {
      snap.state = "fired"
      setTimeout(() => requestSnapshots(which.split(",")), Number(delay))
    }
  }
}
for (const stream of [child.stdout, child.stderr]) {
  let rest = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk) => {
    const parts = (rest + chunk).split(/\r?\n|\r/)
    rest = parts.pop()
    for (const p of parts) onLine(p)
  })
  stream.on("end", () => rest && onLine(rest))
}

/** the probe files: heap-<pid>-<tid>.jsonl */
function probeSeries() {
  const series = new Map()
  for (const f of fs.readdirSync(probeDir)) {
    const m = /^heap-(\d+)-(\d+)\.jsonl$/.exec(f)
    if (!m) continue
    const rows = fs
      .readFileSync(path.join(probeDir, f), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    series.set(`${m[1]}-${m[2]}`, { pid: +m[1], tid: +m[2], rows })
  }
  return series
}
/** the build process: the pid whose main thread reached the largest heap */
function buildPid(series) {
  let best,
    max = -1
  for (const s of series.values())
    for (const r of s.rows) if (r.used > max) ((max = r.used), (best = s.pid))
  return best
}
function requestSnapshots(which) {
  const series = probeSeries()
  const pid = buildPid(series)
  for (const s of series.values()) {
    if (s.pid !== pid) continue
    const isMain = s.tid === 0
    if ((isMain && which.includes("main")) || (!isMain && which.includes("workers"))) {
      // (a worker thread that exited has no live probe any more)
      const last = s.rows.at(-1)
      if (Date.now() - last.ts > 5 * interval + 2000 && !isMain) continue
      fs.writeFileSync(path.join(probeDir, `snap-${pid}-${s.tid}`), "")
      snapRequests.push({ t: Date.now() - t0, pid, tid: s.tid })
      onLine(`[pss-timeline] heap snapshot requested: pid ${pid} thread ${s.tid}`)
    }
  }
}

const samples = []
const tick = () => {
  const pids = descendants(child.pid)
  const s = { t: Date.now() - t0, rss: 0, pss: 0, pssAnon: 0, pssFile: 0, threads: 0, byPid: {} }
  for (const pid of pids) {
    const r = rollup(pid)
    if (!r) continue
    for (const k of ["rss", "pss", "pssAnon", "pssFile"]) s[k] += r[k]
    s.threads += threads(pid)
    s.byPid[pid] = r.pss
  }
  if (s.pss) samples.push(s)
  if (samples.length % 4 === 0) checkHeapTrigger()
}
const timer = setInterval(tick, interval)
tick()
const exit = await new Promise((resolve) =>
  child.on("exit", (code, signal) => resolve({ code, signal })),
)
clearInterval(timer)
const wall = Date.now() - t0

// ---- analysis (pss-analyze.mjs) ------------------------------------------------------------------
const raw = {
  label,
  command: [cmd, ...cmdArgs].join(" "),
  exit,
  wallS: wall / 1000,
  t0,
  intervalMs: interval,
  probeDir,
  lines,
  samples: samples.map(({ byPid, ...s }) => s),
  gc,
  snapRequests,
}
fs.mkdirSync(outDir, { recursive: true })
const out = path.join(outDir, `pss-${label}.json`)
const result = analyze(raw)
fs.writeFileSync(out, JSON.stringify(result, null, 1))
printSummary(result)
console.log(`  -> ${out}`)
process.exit(exit.code ?? 1)
