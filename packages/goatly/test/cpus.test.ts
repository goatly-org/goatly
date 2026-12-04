import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  cgroupCpuQuota,
  cpuCount,
  logicalCpus,
  parseCpuinfoCores,
  parseCpuMax,
  physicalCpus,
} from "../src/node/utils/cpus"
import { findCgroupLevels } from "../src/node/utils/memory-signals"
import { defaultWorkers, TWO_CPU_MIN_PAGES } from "../src/node/build/worker-pool"

const dirs: string[] = []
/** a directory with these files (path → content) */
function tree(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cpus-"))
  dirs.push(dir)
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** /proc/cpuinfo of `sockets` × `cores` cores with `threads` threads each */
const cpuinfo = (sockets: number, cores: number, threads: number) => {
  const blocks: string[] = []
  let processor = 0
  for (let t = 0; t < threads; t++)
    for (let s = 0; s < sockets; s++)
      for (let c = 0; c < cores; c++)
        blocks.push(
          `processor\t: ${processor++}\nmodel name\t: Test CPU\nphysical id\t: ${s}\nsiblings\t: ${cores * threads}\ncore id\t\t: ${c}\ncpu cores\t: ${cores}\n`,
        )
  return `${blocks.join("\n")}\n`
}

describe("cgroup CPU quota", () => {
  it("reads cpu.max", () => {
    expect(parseCpuMax("max 100000\n")).toBeUndefined()
    expect(parseCpuMax("200000 100000\n")).toBe(2)
    expect(parseCpuMax("150000 100000")).toBe(1.5)
    expect(parseCpuMax("50000 100000")).toBe(0.5)
    // (cgroup v1: -1 is no quota)
    expect(parseCpuMax("-1 100000")).toBeUndefined()
    expect(parseCpuMax("")).toBeUndefined()
    expect(parseCpuMax("garbage")).toBeUndefined()
  })

  it("cgroup v2: the lowest quota of the own level and its ancestors", () => {
    const cgroupRoot = tree({
      "build.slice/cpu.max": "400000 100000\n",
      "build.slice/job.scope/cpu.max": "max 100000\n",
    })
    const procRoot = tree({ "self/cgroup": "0::/build.slice/job.scope\n" })
    expect(cgroupCpuQuota({ platform: "linux", procRoot, cgroupRoot })).toBe(4)
    fs.writeFileSync(path.join(cgroupRoot, "build.slice/job.scope/cpu.max"), "250000 100000\n")
    expect(cgroupCpuQuota({ platform: "linux", procRoot, cgroupRoot })).toBe(2.5)
    // a container that sees its own cgroup as the root
    const container = tree({ "cpu.max": "150000 100000\n" })
    const inContainer = tree({ "self/cgroup": "0::/\n" })
    expect(
      cgroupCpuQuota({ platform: "linux", procRoot: inContainer, cgroupRoot: container }),
    ).toBe(1.5)
  })

  it("cgroup v1: cpu.cfs_quota_us / cpu.cfs_period_us of the cpu controller", () => {
    const cgroupRoot = tree({
      "cpu,cpuacct/cpu.cfs_quota_us": "-1\n",
      "cpu,cpuacct/cpu.cfs_period_us": "100000\n",
      "cpu,cpuacct/docker/abc/cpu.cfs_quota_us": "150000\n",
      "cpu,cpuacct/docker/abc/cpu.cfs_period_us": "100000\n",
      "memory/memory.limit_in_bytes": "9223372036854771712\n",
    })
    // (hybrid: the v1 cpu controller wins over the v2 hierarchy; mounted with cpuacct)
    const procRoot = tree({
      "self/cgroup": "5:memory:/docker/abc\n4:cpu,cpuacct:/docker/abc\n0::/\n",
    })
    expect(cgroupCpuQuota({ platform: "linux", procRoot, cgroupRoot })).toBe(1.5)
    expect(
      findCgroupLevels(
        "4:cpu,cpuacct:/docker/abc\n",
        "cpu",
        { v1: ["cpu.cfs_quota_us", "cpu.cfs_period_us"], v2: ["cpu.max"] },
        cgroupRoot,
      ),
    ).toEqual([
      { version: "v1", dir: path.join(cgroupRoot, "cpu,cpuacct/docker/abc") },
      { version: "v1", dir: path.join(cgroupRoot, "cpu,cpuacct") },
    ])
    // (older kernels list the controllers the other way round than the mount is named)
    const reversed = tree({ "self/cgroup": "4:cpuacct,cpu:/docker/abc\n" })
    expect(cgroupCpuQuota({ platform: "linux", procRoot: reversed, cgroupRoot })).toBe(1.5)
    // no quota at any level
    fs.writeFileSync(path.join(cgroupRoot, "cpu,cpuacct/docker/abc/cpu.cfs_quota_us"), "-1\n")
    expect(cgroupCpuQuota({ platform: "linux", procRoot, cgroupRoot })).toBeUndefined()
  })

  it("is none without cgroups, and on other platforms", () => {
    const empty = tree({ "self/cgroup": "" })
    expect(
      cgroupCpuQuota({ platform: "linux", procRoot: empty, cgroupRoot: empty }),
    ).toBeUndefined()
    expect(
      cgroupCpuQuota({ platform: "linux", procRoot: tree({}), cgroupRoot: empty }),
    ).toBeUndefined()
    const cgroupRoot = tree({ "cpu.max": "100000 100000\n" })
    const procRoot = tree({ "self/cgroup": "0::/\n" })
    expect(cgroupCpuQuota({ platform: "darwin", procRoot, cgroupRoot })).toBeUndefined()
    expect(cgroupCpuQuota({ platform: "win32", procRoot, cgroupRoot })).toBeUndefined()
  })
})

describe("physical cores", () => {
  it("counts each core of /proc/cpuinfo once", () => {
    expect(parseCpuinfoCores(cpuinfo(1, 4, 2))).toBe(4)
    expect(parseCpuinfoCores(cpuinfo(2, 8, 2))).toBe(16)
    expect(parseCpuinfoCores(cpuinfo(1, 6, 1))).toBe(6)
    // (ARM, some VMs: no core ids)
    expect(
      parseCpuinfoCores("processor\t: 0\nBogoMIPS\t: 2.00\n\nprocessor\t: 1\n"),
    ).toBeUndefined()
    expect(parseCpuinfoCores("")).toBeUndefined()
  })

  it("is at most the CPUs the process may run on, and those when the system doesn't tell", () => {
    const procRoot = tree({ cpuinfo: cpuinfo(1, 4, 2) })
    expect(physicalCpus({ platform: "linux", procRoot, logical: 8 })).toBe(4)
    // (e.g. a CPU affinity of 2 CPUs)
    expect(physicalCpus({ platform: "linux", procRoot, logical: 2 })).toBe(2)
    expect(physicalCpus({ platform: "linux", procRoot: tree({}), logical: 8 })).toBe(8)
    expect(physicalCpus({ platform: "win32", procRoot, logical: 8 })).toBe(8)
  })
})

describe("cpuCount", () => {
  const noCgroup = () => ({ procRoot: tree({ "self/cgroup": "" }), cgroupRoot: tree({}) })

  it("is the CPUs the process may run on", () => {
    expect(logicalCpus()).toBeGreaterThanOrEqual(1)
    expect(cpuCount({ env: {}, platform: "linux", logical: 8, ...noCgroup() })).toBe(8)
    expect(cpuCount({ env: {}, platform: "darwin", logical: 10 })).toBe(10)
  })

  it("is at most the CPU quota of a container, rounded down", () => {
    const procRoot = tree({ "self/cgroup": "0::/\n" })
    const quota = (cpuMax: string) =>
      cpuCount({
        env: {},
        platform: "linux",
        logical: 64,
        procRoot,
        cgroupRoot: tree({ "cpu.max": cpuMax }),
      })
    expect(quota("200000 100000")).toBe(2)
    // (like Node rounds the quota of cgroup v2, which it knows of – at least one CPU)
    expect(quota("250000 100000")).toBe(2)
    expect(quota("50000 100000")).toBe(1)
    expect(quota("max 100000")).toBe(64)
    // (a quota above the CPUs it may run on)
    expect(quota("12800000 100000")).toBe(64)
  })

  it("takes Gatsby's GATSBY_CPU_COUNT: a number, logical_cores or physical_cores", () => {
    const procRoot = tree({ "self/cgroup": "0::/\n", cpuinfo: cpuinfo(1, 4, 2) })
    const cgroupRoot = tree({ "cpu.max": "200000 100000" })
    const count = (env: NodeJS.ProcessEnv, warn?: (message: string) => void) =>
      cpuCount({ env, platform: "linux", logical: 8, procRoot, cgroupRoot, warn })
    expect(count({})).toBe(2)
    // what was set counts, also beyond the quota
    expect(count({ GATSBY_CPU_COUNT: "6" })).toBe(6)
    expect(count({ GATSBY_CPU_COUNT: "logical_cores" })).toBe(8)
    expect(count({ GATSBY_CPU_COUNT: "physical_cores" })).toBe(4)
    // goatly's own name wins
    expect(count({ GOATLY_CPU_COUNT: "3", GATSBY_CPU_COUNT: "6" })).toBe(3)
    expect(count({ GOATLY_CPU_COUNT: "2.9" })).toBe(2)
    // not understood: ignored, with a warning
    const warnings: string[] = []
    expect(count({ GOATLY_CPU_COUNT: "many" }, (message) => warnings.push(message))).toBe(2)
    expect(count({ GOATLY_CPU_COUNT: "0" }, (message) => warnings.push(message))).toBe(2)
    expect(count({ GATSBY_CPU_COUNT: "all" }, (message) => warnings.push(message))).toBe(2)
    expect(warnings).toHaveLength(3)
    expect(warnings[0]).toContain("GOATLY_CPU_COUNT=many")
    // (the name that was set)
    expect(warnings[2]).toContain("GATSBY_CPU_COUNT=all")
  })
})

describe("the default number of workers", () => {
  const saved = { ...process.env }
  afterEach(() => {
    for (const name of ["GOATLY_CPU_COUNT", "GATSBY_CPU_COUNT", "GOATLY_RENDER_WORKERS"]) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })
  /** the most workers of a build of `pages` pages on `cpus` CPUs */
  const workers = (cpus: number, pages = 1000, configured?: number) => {
    delete process.env.GATSBY_CPU_COUNT
    delete process.env.GOATLY_RENDER_WORKERS
    process.env.GOATLY_CPU_COUNT = String(cpus)
    return defaultWorkers(configured)(pages)
  }

  it("is one less than the CPUs, at most 16", () => {
    expect(workers(1)).toBe(1)
    expect(workers(2)).toBe(1)
    expect(workers(3)).toBe(2)
    expect(workers(4)).toBe(3)
    expect(workers(8)).toBe(7)
    expect(workers(64)).toBe(16)
  })

  it("is a worker on each of 2 CPUs for a large build", () => {
    // (one worker is the main thread alone, with a CPU left idle: worth two workers from here on)
    expect(workers(2, TWO_CPU_MIN_PAGES - 1)).toBe(1)
    expect(workers(2, TWO_CPU_MIN_PAGES)).toBe(2)
    expect(workers(2, 100_000)).toBe(2)
    // (only there: elsewhere the CPU left over is the main thread's)
    expect(workers(1, 100_000)).toBe(1)
    expect(workers(3, 100_000)).toBe(2)
    expect(workers(4, 100_000)).toBe(3)
  })

  it("is what gatsby-config or GOATLY_RENDER_WORKERS say", () => {
    expect(workers(2, 100_000, 1)).toBe(1)
    expect(workers(2, 0, 2)).toBe(2)
    expect(workers(4, 1000, 6)).toBe(6)
    process.env.GOATLY_RENDER_WORKERS = "1"
    expect(defaultWorkers()(100_000)).toBe(1)
    process.env.GOATLY_RENDER_WORKERS = "5"
    expect(defaultWorkers()(0)).toBe(5)
    expect(defaultWorkers(3)(0)).toBe(3)
  })
})
