#!/usr/bin/env node
// Measures wall time and memory of a command including all its child processes and threads (Linux).
//
//   node measure.mjs [--label name] [--json out.json] [--interval 100] -- <command> [args...]
//
// Memory is sampled from /proc for the whole process tree:
//   - peak RSS:  sum of resident memory of all processes (double counts pages shared between processes)
//   - peak PSS:  proportional set size (shared pages split between the processes sharing them) – the
//                fairest "total memory" number for multi-process tools like Gatsby
//   - peak anon: sum of anonymous (heap/stack) resident memory – excludes memory-mapped files such as
//                Gatsby's LMDB databases, which the kernel can drop from the page cache
// Worker threads live inside their process, so they are included automatically.
import fs from "node:fs"
import { spawn } from "node:child_process"

const argv = process.argv.slice(2)
const sep = argv.indexOf("--")
if (sep === -1 || sep === argv.length - 1) {
  console.error(
    "usage: node measure.mjs [--label name] [--json out.json] [--interval ms] -- <command> [args...]",
  )
  process.exit(2)
}
const opts = argv.slice(0, sep)
const [cmd, ...args] = argv.slice(sep + 1)
const opt = (name, fallback) => {
  const i = opts.indexOf(name)
  return i === -1 ? fallback : opts[i + 1]
}
const label = opt("--label", cmd)
const jsonOut = opt("--json", undefined)
const interval = Number(opt("--interval", 100))

function readStatus(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, "utf8")
    const get = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0)
    return { rss: get("VmRSS"), anon: get("RssAnon"), threads: get("Threads") }
  } catch {
    return undefined
  }
}

function readPss(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
    return Number(/^Pss:\s+(\d+)/m.exec(text)?.[1] ?? 0)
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
      // pid (comm) state ppid ...  – comm may contain spaces/parens
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
      if (!children.has(ppid)) children.set(ppid, [])
      children.get(ppid).push(Number(entry))
    } catch {}
  }
  const out = [root]
  for (let i = 0; i < out.length; i++) for (const c of children.get(out[i]) ?? []) out.push(c)
  return out
}

const peak = { rss: 0, pss: 0, anon: 0, processes: 0, threads: 0 }
const timeline = []
const start = performance.now()
const child = spawn(cmd, args, { stdio: "inherit", env: process.env })

function sample() {
  if (!child.pid) return
  let rss = 0
  let pss = 0
  let anon = 0
  let threads = 0
  const pids = descendants(child.pid)
  for (const pid of pids) {
    const s = readStatus(pid)
    if (!s) continue
    rss += s.rss
    anon += s.anon
    threads += s.threads
    pss += readPss(pid)
  }
  peak.rss = Math.max(peak.rss, rss)
  peak.pss = Math.max(peak.pss, pss)
  peak.anon = Math.max(peak.anon, anon)
  peak.processes = Math.max(peak.processes, pids.length)
  peak.threads = Math.max(peak.threads, threads)
  timeline.push({ t: Math.round(performance.now() - start), rss, pss, anon })
}

const timer = setInterval(sample, interval)
sample()

child.on("exit", (code, signal) => {
  clearInterval(timer)
  const wall = (performance.now() - start) / 1000
  const mb = (kb) => Math.round(kb / 1024)
  const result = {
    label,
    exitCode: code,
    signal,
    wallSeconds: Number(wall.toFixed(2)),
    peakRssMB: mb(peak.rss),
    peakPssMB: mb(peak.pss),
    peakAnonMB: mb(peak.anon),
    maxProcesses: peak.processes,
    maxThreads: peak.threads,
    samples: timeline.length,
  }
  console.error(
    `\n[measure] ${label}: ${result.wallSeconds}s wall, peak RSS ${result.peakRssMB} MB, peak PSS ${result.peakPssMB} MB, peak anon ${result.peakAnonMB} MB (${result.maxProcesses} processes, ${result.maxThreads} threads)`,
  )
  if (jsonOut) {
    fs.writeFileSync(
      jsonOut,
      JSON.stringify(
        {
          ...result,
          timeline: timeline.map((s) => ({
            t: s.t,
            rssMB: mb(s.rss),
            pssMB: mb(s.pss),
            anonMB: mb(s.anon),
          })),
        },
        null,
        2,
      ),
    )
  }
  process.exit(code ?? 1)
})
