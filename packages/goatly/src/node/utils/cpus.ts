/**
 * How many CPUs a build may use, which sizes its worker threads. Correct in containers: on Linux
 * the CPU quota of every cgroup level counts (`docker run --cpus=2`, a Kubernetes CPU limit).
 * os.availableParallelism() knows the CPUs the process may run on (its affinity, e.g.
 * `--cpuset-cpus`) and, with cgroup v2, the quota of its own cgroup – not a quota of cgroup v1 (a
 * 1.5-CPU quota there: all 4 CPUs of the machine, Node 22.23), so a container with 2 CPUs' worth
 * of time on a 64-core host could start 16 workers that share them.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { compatEnv } from "./env"
import { findCgroupLevels } from "./memory-signals"

const SYSCTL = "/usr/sbin/sysctl"

export interface CpuOptions {
  env?: NodeJS.ProcessEnv
  /** /proc (for tests) */
  procRoot?: string
  /** where cgroups are mounted, /sys/fs/cgroup (for tests) */
  cgroupRoot?: string
  platform?: NodeJS.Platform
  /** the logical CPUs this process may run on (for tests) */
  logical?: number
  /** told about a setting that is not understood */
  warn?: (message: string) => void
}

/** the logical CPUs this process may run on (its CPU affinity, where the runtime knows it) */
export function logicalCpus(): number {
  return Math.max(1, os.availableParallelism?.() ?? os.cpus().length)
}

/** the CPUs of a cgroup v2 `cpu.max` ("<quota> <period>" in µs, "max": none), undefined: no quota */
export function parseCpuMax(text: string): number | undefined {
  const [quota, period] = text.trim().split(/\s+/).map(Number)
  return quota! > 0 && period! > 0 ? quota! / period! : undefined
}

/**
 * The CPU quota (in CPUs, e.g. 1.5) of this process's cgroups, the lowest of every level's:
 * cgroup v2's `cpu.max`, v1's `cpu.cfs_quota_us` / `cpu.cfs_period_us`. undefined: none (or not
 * Linux).
 */
export function cgroupCpuQuota(options: CpuOptions = {}): number | undefined {
  if ((options.platform ?? process.platform) !== "linux") return undefined
  const read = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8")
    } catch {
      return undefined
    }
  }
  const levels = findCgroupLevels(
    read(path.join(options.procRoot ?? "/proc", "self/cgroup")) ?? "",
    "cpu",
    { v1: ["cpu.cfs_quota_us", "cpu.cfs_period_us"], v2: ["cpu.max"] },
    options.cgroupRoot,
  )
  let quota: number | undefined
  for (const { version, dir } of levels) {
    const cpus =
      version === "v2"
        ? parseCpuMax(read(path.join(dir, "cpu.max")) ?? "")
        : parseCpuMax(
            `${read(path.join(dir, "cpu.cfs_quota_us")) ?? ""} ${read(path.join(dir, "cpu.cfs_period_us")) ?? ""}`,
          )
    if (cpus !== undefined) quota = Math.min(quota ?? Infinity, cpus)
  }
  return quota
}

/** the cores of /proc/cpuinfo (each "physical id" and "core id" once), undefined: not told */
export function parseCpuinfoCores(cpuinfo: string): number | undefined {
  const cores = new Set<string>()
  for (const block of cpuinfo.split(/\n\s*\n/)) {
    const field = (name: string) => new RegExp(`^${name}\\s*:\\s*(\\S+)`, "m").exec(block)?.[1]
    const core = field("core id")
    if (core !== undefined) cores.add(`${field("physical id") ?? ""}:${core}`)
  }
  return cores.size > 0 ? cores.size : undefined
}

/**
 * The physical cores (without SMT siblings, as Gatsby counts CPUs by default) – at most the
 * logical CPUs the process may run on. Linux: /proc/cpuinfo, macOS: `sysctl hw.physicalcpu`; where
 * the system doesn't tell (other platforms, some VMs and ARM boards): the logical CPUs.
 */
export function physicalCpus(options: CpuOptions = {}): number {
  const logical = options.logical ?? logicalCpus()
  const platform = options.platform ?? process.platform
  let cores: number | undefined
  try {
    if (platform === "linux")
      cores = parseCpuinfoCores(
        fs.readFileSync(path.join(options.procRoot ?? "/proc", "cpuinfo"), "utf8"),
      )
    else if (platform === "darwin")
      cores = Number(
        execFileSync(SYSCTL, ["-n", "hw.physicalcpu"], { encoding: "utf8", timeout: 2000 }),
      )
  } catch {}
  return cores !== undefined && cores >= 1 ? Math.min(logical, Math.floor(cores)) : logical
}

/**
 * The CPUs a build plans its worker threads with:
 * 1. GOATLY_CPU_COUNT (or Gatsby's GATSBY_CPU_COUNT, so a site tuned for Gatsby builds with as
 *    many workers here): a number, `logical_cores` or `physical_cores`;
 * 2. else the logical CPUs the process may run on, at most the CPU quota of its cgroups (Linux),
 *    rounded down like Node rounds the quota it knows of – at least 1.
 */
export function cpuCount(options: CpuOptions = {}): number {
  const logical = options.logical ?? logicalCpus()
  const env = options.env ?? process.env
  const setting = compatEnv("GOATLY_CPU_COUNT", env)?.trim()
  if (setting) {
    if (setting === "logical_cores") return logical
    if (setting === "physical_cores") return physicalCpus({ ...options, logical })
    const count = Number(setting)
    if (Number.isFinite(count) && count >= 1) return Math.floor(count)
    // (the name that was set: Gatsby's is read when goatly's is not set)
    const name = env.GOATLY_CPU_COUNT ? "GOATLY_CPU_COUNT" : "GATSBY_CPU_COUNT"
    options.warn?.(
      `${name}=${setting} is not a number of CPUs, "logical_cores" or "physical_cores" – ignored`,
    )
  }
  const quota = cgroupCpuQuota(options)
  return quota === undefined ? logical : Math.max(1, Math.min(logical, Math.floor(quota)))
}
