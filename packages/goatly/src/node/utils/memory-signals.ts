/**
 * Measured memory signals: how much memory this build process may still use, sampled often (an
 * adaptive worker pool samples every 250 ms – a Linux sample reads a few small /proc and cgroup
 * files, tens of µs). Correct in containers: on Linux the headroom of every cgroup level counts, its
 * page cache as free. (Not process.availableMemory(): on Node it counts the page cache as used
 * – it fell by 1 GB after a 1 GB file was written – and on Bun it ignores cgroups.)
 */
import { type ChildProcess, execFile, execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const MB = 1024 * 1024
/** cgroup limits from here on mean "none" (cgroup v1 reports 2^63 − a page) */
const UNLIMITED = 2 ** 60
const VM_STAT = "/usr/bin/vm_stat"
const SYSCTL = "/usr/sbin/sysctl"
/** how often macOS's `vm_stat` runs in the background (ms; one run takes ~10 ms) */
const VM_STAT_INTERVAL_MS = 1000
/**
 * How long (ms) the limits of the process's cgroup levels are taken as read. What changes with the
 * build – usage, page cache, pressure – is read for every sample; the limits change when somebody
 * changes them (`systemctl set-property`, a pod resized in place): a sampler follows that within a
 * second.
 */
const CGROUP_LIMITS_MS = 1000
/**
 * How often (ms) a sampler looks whether the process was moved to another cgroup
 * (/proc/self/cgroup changed): its levels are found again then
 */
const CGROUP_MOVED_MS = 30_000
/**
 * The oldest system reading (ms) a single sample takes from the process's sampler (macOS: `vm_stat`
 * ran no longer ago – one and a half of the background's intervals: while that runs, a single
 * sample starts no `vm_stat` of its own; Linux: the cgroup limits, which are never older than
 * CGROUP_LIMITS_MS)
 */
const ONCE_MAX_AGE_MS = 1.5 * VM_STAT_INTERVAL_MS

type MemorySource = "cgroup-v2" | "cgroup-v1" | "meminfo" | "darwin" | "os" | "test"

export interface MemorySample {
  /** performance.now() when taken (ms) */
  t: number
  /** memory (MB) this process can still get now: free + reclaimable, the lowest of the system's and every cgroup level's */
  availMb: number
  /** this process's own memory (MB): anonymous RSS (all threads) */
  ownMb: number
  /** the effective memory limit (MB): min(total memory, cgroup limits) */
  limitMb: number
  /** cumulative PSI "some" stall time (µs), when available */
  psiSomeUs?: number
  /** the OS's own memory pressure level (macOS: kern.memorystatus_vm_pressure_level), when known */
  pressureLevel?: "normal" | "warn" | "critical"
  /** age (ms) of the system reading behind availMb (0, except between macOS vm_stat samples) */
  ageMs: number
  source: MemorySource
}

export interface MemorySampler {
  /**
   * A sample of the memory now – never throws. Read for it: usage, page cache, pressure and the
   * process's own memory; up to a second old: the cgroup limits (Linux), `vm_stat` (macOS, see
   * `ageMs`). `progress.queried`: pages queried so far (only the test fake, GOATLY_TEST_MEMORY,
   * uses it).
   */
  sample(progress?: { queried: number }): MemorySample
  /** stops sampling in the background (macOS), when no other sampler shares it */
  close(): void
}

export interface MemorySamplerOptions {
  env?: NodeJS.ProcessEnv
  /** /proc (for tests) */
  procRoot?: string
  /** where cgroups are mounted, /sys/fs/cgroup (for tests) */
  cgroupRoot?: string
  platform?: NodeJS.Platform
  /**
   * how long (ms) cgroup limits are taken as read, see CGROUP_LIMITS_MS – 0: they are read, and the
   * process's cgroup looked up, for every sample (for tests)
   */
  limitsMs?: number
}

/** what a sampler reads from: one per process for the default options (see sharedSource) */
interface SampleSource {
  /**
   * `maxAgeMs`: the oldest reading of what is not read for every sample (macOS: `vm_stat`; Linux:
   * the cgroup limits) the sample may be made of – older ones are read again, synchronously
   */
  sample(progress?: { queried: number }, maxAgeMs?: number): MemorySample
  /** starts and stops what runs in the background (macOS) */
  start(): void
  stop(): void
}

/** a cgroup level whose memory limit applies to this process: its own, or an ancestor */
export interface CgroupLevel {
  version: "v1" | "v2"
  dir: string
}

/**
 * Memory (MB) that is available on macOS, like Activity Monitor computes it:
 * total − (app memory + wired + compressed), from `vm_stat` output. Unlike os.freemem() (only
 * completely free pages – often ~100 MB on a busy Mac) this counts reclaimable file cache and
 * inactive memory as available. undefined when the output can't be parsed.
 */
export function parseVmStatAvailableMb(vmStat: string, totalBytes: number): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1])
  const pages = (label: string) => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(vmStat)
    return match ? Number(match[1]) : NaN
  }
  const appPages = pages("Anonymous pages") - pages("Pages purgeable")
  const usedPages = appPages + pages("Pages wired down") + pages("Pages occupied by compressor")
  if (!(pageSize > 0) || Number.isNaN(usedPages)) return undefined
  return Math.max(0, (totalBytes - usedPages * pageSize) / MB)
}

/**
 * macOS's memory pressure level – what Activity Monitor's "Memory Pressure" shows – from
 * `sysctl -n kern.memorystatus_vm_pressure_level` (1 normal, 2 warn, 4 critical), undefined when
 * the output is something else
 */
export function parsePressureLevel(text: string): "normal" | "warn" | "critical" | undefined {
  const value = text.trim()
  return value === "1" ? "normal" : value === "2" ? "warn" : value === "4" ? "critical" : undefined
}

/** MemTotal and MemAvailable (free + reclaimable, the kernel's estimate) of /proc/meminfo, in MB */
export function parseMeminfo(text: string): { totalMb: number; availableMb: number } | undefined {
  const total = /^MemTotal:\s+(\d+) kB/m.exec(text)
  const available = /^MemAvailable:\s+(\d+) kB/m.exec(text)
  if (!total || !available) return undefined
  return { totalMb: Number(total[1]) / 1024, availableMb: Number(available[1]) / 1024 }
}

/** RssAnon of /proc/<pid>/status (MB): the process's anonymous resident memory */
export function parseStatusRssAnonMb(text: string): number | undefined {
  const match = /^RssAnon:\s+(\d+) kB/m.exec(text)
  return match ? Number(match[1]) / 1024 : undefined
}

/** a cgroup limit (bytes) – memory.max, memory.high, memory.limit_in_bytes: Infinity for none, NaN for garbage */
export function parseCgroupLimit(text: string): number {
  const value = text.trim()
  if (value === "max") return Infinity
  const bytes = value === "" ? NaN : Number(value)
  return bytes >= UNLIMITED || bytes < 0 ? Infinity : bytes
}

/** a pattern per memory.stat key (~1 µs for a file's keys – splitting it into lines costs 5) */
const statKeys = new Map<string, RegExp>()

/** the value of the first of `keys` in memory.stat, else 0 */
function statValue(text: string, ...keys: string[]): number {
  for (const key of keys) {
    let pattern = statKeys.get(key)
    if (!pattern) statKeys.set(key, (pattern = new RegExp(`^${key} (\\d+)$`, "m")))
    const match = pattern.exec(text)
    if (match) return Number(match[1])
  }
  return 0
}

/**
 * The page cache counters (bytes) of a cgroup's memory.stat – hierarchical (descendants included):
 * v1's total_* keys (the plain keys without them), v2's keys are. `hierarchicalLimit` (v1): the
 * lowest limit of the cgroup and its ancestors (Infinity for none).
 */
export function parseCgroupStat(
  text: string,
  version: "v1" | "v2",
): {
  activeFile: number
  inactiveFile: number
  dirty: number
  writeback: number
  hierarchicalLimit?: number
} {
  const value = (...keys: string[]) => statValue(text, ...keys)
  if (version === "v2")
    return {
      activeFile: value("active_file"),
      inactiveFile: value("inactive_file"),
      dirty: value("file_dirty"),
      writeback: value("file_writeback"),
    }
  const hierarchical = /^hierarchical_memory_limit (\d+)$/m.exec(text)?.[1]
  return {
    activeFile: value("total_active_file", "active_file"),
    inactiveFile: value("total_inactive_file", "inactive_file"),
    dirty: value("total_dirty", "dirty"),
    writeback: value("total_writeback", "writeback"),
    ...(hierarchical !== undefined ? { hierarchicalLimit: parseCgroupLimit(hierarchical) } : {}),
  }
}

/** the "some" line's total= (µs) of a PSI file (/proc/pressure/memory, memory.pressure) */
export function parsePsiSomeTotal(text: string): number | undefined {
  const match = /^some .*\btotal=(\d+)/m.exec(text)
  return match ? Number(match[1]) : undefined
}

/**
 * GOATLY_TEST_MEMORY (for tests), e.g. "0:16000,200:3000,400:16000": the memory capacity (MB)
 * from a number of queried pages on, sorted by pages (a bare "8000": from 0 on). Invalid entries are
 * left out.
 */
export function parseTestMemory(spec: string): Array<[queried: number, capacityMb: number]> {
  const steps: Array<[number, number]> = []
  for (const entry of spec.split(",")) {
    const parts = entry.split(":").map((part) => part.trim())
    if (parts.length > 2 || parts.some((part) => part === "")) continue
    const [queried, capacityMb] = parts.length === 2 ? parts.map(Number) : [0, Number(parts[0])]
    if (queried >= 0 && capacityMb >= 0) steps.push([queried, capacityMb])
  }
  return steps.sort((a, b) => a[0] - b[0])
}

/**
 * The capacity of the step with the largest key <= `queried` (before the first key: the first
 * capacity; Infinity without steps)
 */
export function capacityAt(steps: Array<[number, number]>, queried: number): number {
  let step: [number, number] | undefined
  for (const s of steps) if (s[0] <= queried && (!step || s[0] >= step[0])) step = s
  if (!step) for (const s of steps) if (!step || s[0] < step[0]) step = s
  return step ? step[1] : Infinity
}

/**
 * The cgroup levels of a controller (e.g. "memory", "cpu") that apply to this process, from
 * /proc/self/cgroup: its own cgroup – or, when that isn't visible here (e.g. in a container that
 * sees only its part of the hierarchy), the nearest ancestor that is, else the mount – then each
 * ancestor, up to the mount. Only levels that have all of `files` (by cgroup version) are returned:
 * the root of cgroup v2 has no limits. cgroup v1's controller wins over a v2 hierarchy (hybrid
 * setups mount both).
 */
export function findCgroupLevels(
  procSelfCgroup: string,
  controller: string,
  files: Record<CgroupLevel["version"], string[]>,
  root = "/sys/fs/cgroup",
): CgroupLevel[] {
  let v1: string | undefined
  /** the controllers mounted with it, as the mount is named (e.g. "cpu,cpuacct") */
  let mounted = controller
  let v2: string | undefined
  for (const line of procSelfCgroup.split("\n")) {
    const match = /^(\d+):([^:]*):(.*)$/.exec(line.trim())
    if (!match) continue
    if (match[1] === "0" && match[2] === "") v2 = match[3]
    else if (match[2].split(",").includes(controller)) {
      v1 = match[3]
      mounted = match[2]
    }
  }
  const version = v1 !== undefined ? "v1" : "v2"
  const own = v1 ?? v2
  if (own === undefined) return []
  const mount = version === "v2" ? root : v1Mount(root, controller, mounted)
  const levels: CgroupLevel[] = []
  // (normalized: "/.." – a cgroup outside the namespace's root – can't leave the mount)
  for (let rel = path.posix.join("/", own); ; rel = path.posix.dirname(rel)) {
    const dir = rel === "/" ? mount : path.join(mount, rel)
    if (files[version].every((file) => fs.existsSync(path.join(dir, file))))
      levels.push({ version, dir })
    if (rel === "/") return levels
  }
}

/**
 * Where a cgroup v1 controller is mounted below `root`: under its own name (often a link to the
 * mount it shares), under the names it is mounted with as /proc/self/cgroup lists them – or in the
 * other order ("cpuacct,cpu" for the mount "cpu,cpuacct").
 */
function v1Mount(root: string, controller: string, mounted: string): string {
  for (const name of [controller, mounted]) {
    const dir = path.join(root, name)
    if (fs.existsSync(dir)) return dir
  }
  try {
    const shared = fs.readdirSync(root).find((name) => name.split(",").includes(controller))
    if (shared) return path.join(root, shared)
  } catch {}
  return path.join(root, controller)
}

/**
 * The cgroup levels whose memory limits apply to this process (see findCgroupLevels): those with
 * a limit and usage file.
 */
export function findMemoryCgroups(procSelfCgroup: string, root = "/sys/fs/cgroup"): CgroupLevel[] {
  return findCgroupLevels(
    procSelfCgroup,
    "memory",
    {
      v1: ["memory.limit_in_bytes", "memory.usage_in_bytes"],
      v2: ["memory.max", "memory.current"],
    },
    root,
  )
}

/** a reading of a file, undefined when it can't be read or parsed */
function readWith<T>(file: string, parse: (text: string) => T | undefined): T | undefined {
  try {
    return parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

const read = (file: string) => fs.readFileSync(file, "utf8")

/** a byte count (memory.current, memory.usage_in_bytes), NaN for garbage */
function parseBytes(text: string): number {
  const value = text.trim()
  return value === "" ? NaN : Number(value)
}

/** the process's RSS (MB) – 0 when it can't be measured (Node reads /proc/self/stat on Linux) */
function rssMb(): number {
  try {
    const usage = process.memoryUsage
    return (typeof usage.rss === "function" ? usage.rss() : usage().rss) / MB
  } catch {
    return 0
  }
}

/** the memory (MB) of the machine, or the container limit Node sees when that is smaller */
function totalMb(): number {
  const total = os.totalmem()
  const constrained =
    typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0
  return (constrained > 0 && constrained < total ? constrained : total) / MB
}

/** the process's anonymous RSS (MB) from /proc/self/status, else its RSS */
function ownMemory(platform: NodeJS.Platform, procRoot: string): () => number {
  if (platform !== "linux") return rssMb
  const status = path.join(procRoot, "self/status")
  return () => readWith(status, parseStatusRssAnonMb) ?? rssMb()
}

/** the files of a cgroup level */
interface LevelFiles {
  version: "v1" | "v2"
  limits: string[]
  /** the lowest limit of `limits` (bytes) as last read – undefined: they can't be read */
  limit?: number
  usage: string
  stat: string
  /** the topmost level seen: only its hierarchical limit (v1) can come from levels not seen */
  top: boolean
}

/** the limit and the headroom below it (bytes) of a cgroup level, undefined without a limit */
function readLevel(level: LevelFiles): { limit: number; headroom: number } | undefined {
  try {
    let limit = level.limit
    if (limit === undefined) return undefined
    let stat: ReturnType<typeof parseCgroupStat> | undefined
    // (v1: hierarchical_memory_limit, the lowest limit up the hierarchy – needed at the top level
    // only: each ancestor seen is a level of its own, with its own usage)
    if (level.version === "v1" && (limit < Infinity || level.top)) {
      stat = parseCgroupStat(read(level.stat), "v1")
      limit = Math.min(limit, stat.hierarchicalLimit ?? Infinity)
    }
    if (!(limit < Infinity)) return undefined
    const usage = parseBytes(read(level.usage))
    stat ??= parseCgroupStat(read(level.stat), level.version)
    if (!(usage >= 0)) return undefined
    // page cache is reclaimable – active or inactive (reading a file again makes it active), dirty
    // pages once they are written back, as the kernel's MemAvailable counts them: the HTML a build
    // writes stays dirty for up to 30 s, and counting it as used would make the build's own output
    // look like memory other processes took (the reserve covers the writeback)
    const clean = Math.max(0, stat.activeFile + stat.inactiveFile)
    return { limit, headroom: limit - Math.max(0, usage - clean) }
  } catch {
    return undefined
  }
}

/** the lowest of a level's limits (bytes; Infinity: none, NaN: garbage), undefined when unreadable */
function readLimit(files: string[]): number | undefined {
  try {
    let limit = Infinity
    for (const file of files) limit = Math.min(limit, parseCgroupLimit(read(file)))
    return limit
  } catch {
    return undefined
  }
}

/**
 * Linux: /proc/meminfo, the usage and page cache of every cgroup level, the pressure and the
 * process's own memory are read for every sample. The levels' limits are read again when they are
 * older than CGROUP_LIMITS_MS – a level without a limit costs a sample nothing in between. Which
 * levels there are, and where the pressure is reported, is found once (`find`), and again when the
 * process was moved to another cgroup (looked up every CGROUP_MOVED_MS).
 */
function linuxSource(options: MemorySamplerOptions): SampleSource {
  const proc = options.procRoot ?? "/proc"
  const meminfo = path.join(proc, "meminfo")
  const selfCgroup = path.join(proc, "self/cgroup")
  const own = ownMemory("linux", proc)
  const limitsMs = options.limitsMs ?? CGROUP_LIMITS_MS
  const movedMs =
    options.limitsMs === undefined ? CGROUP_MOVED_MS : Math.min(limitsMs, CGROUP_MOVED_MS)
  let files: LevelFiles[] = []
  let psi: string | undefined
  /** /proc/self/cgroup as the levels were found for, and when it was last looked at */
  let membership: string | undefined
  let lookedAt = -Infinity
  let limitsAt = -Infinity
  const find = (text: string) => {
    membership = text
    const levels = findMemoryCgroups(text, options.cgroupRoot)
    files = levels.map(({ version, dir }, i) => ({
      version,
      limits:
        version === "v2"
          ? [path.join(dir, "memory.max"), path.join(dir, "memory.high")]
          : [path.join(dir, "memory.limit_in_bytes")],
      usage: path.join(dir, version === "v2" ? "memory.current" : "memory.usage_in_bytes"),
      stat: path.join(dir, "memory.stat"),
      top: i === levels.length - 1,
    }))
    // the own cgroup's pressure (v2), else the system's – when the kernel reports it
    psi = [
      ...(levels[0]?.version === "v2" ? [path.join(levels[0].dir, "memory.pressure")] : []),
      path.join(proc, "pressure/memory"),
    ].find((file) => readWith(file, parsePsiSomeTotal) !== undefined)
    limitsAt = -Infinity
  }
  /**
   * (a file that can't be read this once – e.g. too many open files – must not hide a limit for as
   * long as limits are kept: the levels and a limit read before stay, and the next sample reads
   * again)
   */
  const refresh = (t: number, maxAgeMs: number) => {
    if (!(t - lookedAt < Math.min(movedMs, maxAgeMs))) {
      const text = readWith(selfCgroup, (cgroup) => cgroup)
      if (text !== undefined) {
        lookedAt = t
        if (text !== membership) find(text)
      } else if (membership === undefined) {
        // (nothing found yet: no levels, until it can be read)
        find("")
        membership = undefined
      }
    }
    if (t - limitsAt < Math.min(limitsMs, maxAgeMs)) return
    limitsAt = t
    for (const level of files) {
      const limit = readLimit(level.limits)
      if (limit === undefined) limitsAt = -Infinity
      else level.limit = limit
    }
  }
  return {
    sample(_progress, maxAgeMs = Infinity) {
      const t = performance.now()
      refresh(t, maxAgeMs)
      const system = readWith(meminfo, parseMeminfo)
      let availMb = system ? system.availableMb : os.freemem() / MB
      let limitMb = system ? system.totalMb : os.totalmem() / MB
      let source: MemorySource = system ? "meminfo" : "os"
      for (const level of files) {
        const cgroup = readLevel(level)
        if (!cgroup) continue
        availMb = Math.min(availMb, cgroup.headroom / MB)
        limitMb = Math.min(limitMb, cgroup.limit / MB)
        source = level.version === "v2" ? "cgroup-v2" : "cgroup-v1"
      }
      const psiSomeUs = psi ? readWith(psi, parsePsiSomeTotal) : undefined
      return {
        t,
        availMb: Math.max(0, availMb),
        ownMb: own(),
        limitMb,
        ...(psiSomeUs !== undefined ? { psiSomeUs } : {}),
        ageMs: 0,
        source,
      }
    },
    start() {},
    stop() {},
  }
}

/**
 * macOS: `vm_stat` (Activity Monitor's available memory) runs every second in the background
 * (between `start` and `stop`); in between, the process's own growth since is subtracted. The first
 * sample before a background result runs it synchronously – and so does a sample that asks for a
 * reading no older than `maxAgeMs` when the last one is (nothing runs in the background, or the
 * event loop was kept from it). After each background run, `sysctl` reads the memory pressure level
 * (macOS compresses and swaps out idle memory before it runs out: the level, not the available
 * memory, says when that slows the system down).
 */
function darwinSource(): SampleSource {
  let reading: { availMb: number; ownMb: number; t: number } | undefined
  let pressureLevel: MemorySample["pressureLevel"]
  let synchronous = false
  /** counts the background loops started: one that was stopped ends when it sees another number */
  let run = 0
  let polling = false
  let timer: NodeJS.Timeout | undefined
  let child: ChildProcess | undefined
  /** `ownMb` and `t`: when vm_stat ran (not when its output arrived: the build grew meanwhile) */
  const record = (out: string, ownMb: number, t: number) => {
    const availMb = parseVmStatAvailableMb(out, os.totalmem())
    // (a background run that began before a synchronous one arrives after it: the later one counts)
    if (availMb !== undefined && !(reading && reading.t > t)) reading = { availMb, ownMb, t }
  }
  const next = (id: number) => {
    if (id !== run || !polling) return
    const ownMb = rssMb()
    const t = performance.now()
    child = execFile(VM_STAT, { encoding: "utf8", timeout: 2000 }, (error, out) => {
      if (id !== run || !polling) return
      child = undefined
      if (!error) record(out, ownMb, t)
      const args = ["-n", "kern.memorystatus_vm_pressure_level"]
      child = execFile(SYSCTL, args, { encoding: "utf8", timeout: 2000 }, (failed, level) => {
        if (id !== run || !polling) return
        child = undefined
        pressureLevel = failed ? undefined : parsePressureLevel(level)
        timer = setTimeout(() => next(id), VM_STAT_INTERVAL_MS)
        timer.unref()
      })
    })
  }
  return {
    sample(_progress, maxAgeMs = Infinity) {
      const t = performance.now()
      // (without a reading: once for the samples that take any – a vm_stat that fails is not run
      // for each of a sampler's; it is for each single sample, as ever)
      const stale = reading ? t - reading.t > maxAgeMs : !synchronous || maxAgeMs < Infinity
      if (stale) {
        synchronous = true
        try {
          const ownMb = rssMb()
          const at = performance.now()
          record(execFileSync(VM_STAT, { encoding: "utf8", timeout: 2000 }), ownMb, at)
        } catch {}
      }
      const ownMb = rssMb()
      const limitMb = totalMb()
      if (!reading) return { t, availMb: os.freemem() / MB, ownMb, limitMb, ageMs: 0, source: "os" }
      return {
        t,
        availMb: Math.max(0, reading.availMb - (ownMb - reading.ownMb)),
        ownMb,
        limitMb,
        ...(pressureLevel ? { pressureLevel } : {}),
        ageMs: Math.max(0, performance.now() - reading.t),
        source: "darwin",
      }
    },
    start() {
      if (polling) return
      polling = true
      synchronous = false
      // (a reading a single sample left a while ago is not what the first samples are made of)
      if (reading && performance.now() - reading.t > ONCE_MAX_AGE_MS) reading = undefined
      next(++run)
    },
    stop() {
      polling = false
      run++
      clearTimeout(timer)
      child?.kill()
      child = undefined
      // (the pressure level is only read in the background: none without it)
      pressureLevel = undefined
    },
  }
}

/** GOATLY_TEST_MEMORY: a capacity by pages queried, the process's own memory taken from it */
function testSource(steps: Array<[number, number]>, own: () => number): SampleSource {
  const limitMb = Math.max(...steps.map((step) => step[1]))
  return {
    sample(progress) {
      const t = performance.now()
      const ownMb = own()
      const capacity = capacityAt(steps, progress?.queried ?? 0)
      return { t, availMb: Math.max(0, capacity - ownMb), ownMb, limitMb, ageMs: 0, source: "test" }
    },
    start() {},
    stop() {},
  }
}

function createSource(options: MemorySamplerOptions): SampleSource {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const steps = env.GOATLY_TEST_MEMORY ? parseTestMemory(env.GOATLY_TEST_MEMORY) : []
  if (steps.length > 0) return testSource(steps, ownMemory(platform, options.procRoot ?? "/proc"))
  if (platform === "linux") return linuxSource(options)
  if (platform === "darwin") return darwinSource()
  return {
    sample: () => ({
      t: performance.now(),
      availMb: os.freemem() / MB,
      ownMb: rssMb(),
      limitMb: totalMb(),
      ageMs: 0,
      source: "os",
    }),
    start() {},
    stop() {},
  }
}

/** a source and the samplers open on it: the background work (macOS) runs while there is one */
interface SourceUse {
  /** GOATLY_TEST_MEMORY when it was made */
  key: string
  source: SampleSource
  samplers: number
}

/** the source of this process's memory, of this thread (see sharedSource) */
let shared: SourceUse | undefined

/**
 * The one source that every sampler and single sample of this thread reads from when it asks for
 * this process's memory (no option but the process's own `env`) – undefined for another. The
 * build's heap growth, its adaptive pool and the planners so share what is found once (Linux: the
 * cgroup levels and their limits) and what runs in the background (macOS: one `vm_stat` a second,
 * not one per sampler, and none per single sample while that runs). A new one is made when
 * GOATLY_TEST_MEMORY changed (tests).
 */
function sharedSource(options: MemorySamplerOptions): SourceUse | undefined {
  if (options.env !== undefined && options.env !== process.env) return undefined
  if (options.procRoot !== undefined || options.cgroupRoot !== undefined) return undefined
  if (options.platform !== undefined || options.limitsMs !== undefined) return undefined
  const key = process.env.GOATLY_TEST_MEMORY ?? ""
  // (samplers open on the old one keep it, and stop it when the last of them closes)
  if (shared?.key !== key) shared = { key, source: createSource({}), samplers: 0 }
  return shared
}

/**
 * A sampler of the memory this process may still use (see MemorySample). Linux: the cgroup levels
 * are found once, their limits read once a second, their usage on every sample – the lowest of
 * MemAvailable and each level's headroom (limit − usage, page cache counted as free). macOS:
 * `vm_stat` every second in the background (close() stops it, when no other sampler of this
 * process's memory is open: they share one, see sharedSource). Elsewhere (Windows): os.freemem()
 * only – no pressure, commit charge or job-object limit is read there. GOATLY_TEST_MEMORY (tests,
 * every OS): a capacity by pages queried, see parseTestMemory.
 */
export function createMemorySampler(options: MemorySamplerOptions = {}): MemorySampler {
  const use = sharedSource(options) ?? { key: "", source: createSource(options), samplers: 0 }
  if (use.samplers++ === 0) use.source.start()
  let closed = false
  // (its first sample: of a reading as young as a single sample's – another sampler's background
  // run may not have been heard of for as long as the event loop was busy)
  let maxAgeMs: number | undefined = ONCE_MAX_AGE_MS
  return {
    sample(progress) {
      const sample = use.source.sample(progress, maxAgeMs)
      maxAgeMs = undefined
      return sample
    },
    close() {
      if (closed) return
      closed = true
      if (--use.samplers === 0) use.source.stop()
    },
  }
}

/**
 * One sample, synchronously, for a decision made now and then (a plan, a replacement worker) –
 * from the process's source (see sharedSource), so it finds no cgroup levels, reads their limits
 * only when a second passed since they were last read, and on macOS runs `vm_stat` only when the last reading is
 * older than `maxAgeMs` (by default ONCE_MAX_AGE_MS – none while a sampler's background run keeps
 * it fresh; the process's own growth since the reading is subtracted). `maxAgeMs: 0`: everything
 * is read now – after memory was freed for the sample to tell.
 */
export function sampleMemoryOnce(
  options: MemorySamplerOptions & { maxAgeMs?: number } = {},
): MemorySample {
  const source = sharedSource(options)?.source ?? createSource(options)
  return source.sample(undefined, options.maxAgeMs ?? ONCE_MAX_AGE_MS)
}
