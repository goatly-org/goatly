import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  capacityAt,
  createMemorySampler,
  findMemoryCgroups,
  parseCgroupLimit,
  parseCgroupStat,
  parseMeminfo,
  parsePressureLevel,
  parsePsiSomeTotal,
  parseStatusRssAnonMb,
  parseTestMemory,
  sampleMemoryOnce,
} from "../src/node/utils/memory-signals"

const MB = 1024 * 1024
const GB = 1024 * MB

const meminfo = (totalMb: number, availableMb: number) =>
  `MemTotal:       ${totalMb * 1024} kB\nMemFree:          524288 kB\nMemAvailable:   ${availableMb * 1024} kB\nBuffers:          102400 kB\nCached:          4194304 kB\n`
const status = (rssAnonMb: number) =>
  `Name:\tnode\nState:\tR (running)\nVmRSS:\t  ${rssAnonMb * 1024 + 2048} kB\nRssAnon:\t  ${rssAnonMb * 1024} kB\nRssFile:\t    2048 kB\nRssShmem:\t       0 kB\nThreads:\t11\n`
const psi = (some: number) =>
  `some avg10=0.00 avg60=0.00 avg300=0.00 total=${some}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${Math.floor(some / 2)}\n`
const v2Stat = (file: { active?: number; inactive?: number; dirty?: number; writeback?: number }) =>
  [
    "anon 1073741824",
    `file ${(file.active ?? 0) + (file.inactive ?? 0)}`,
    "kernel 8388608",
    "shmem 0",
    `file_mapped 0`,
    `file_dirty ${file.dirty ?? 0}`,
    `file_writeback ${file.writeback ?? 0}`,
    "inactive_anon 1073741824",
    "active_anon 0",
    `inactive_file ${file.inactive ?? 0}`,
    `active_file ${file.active ?? 0}`,
    "unevictable 0",
    "workingset_refault_file 12",
    "",
  ].join("\n")
const v1Stat = (file: {
  active?: number
  inactive?: number
  dirty?: number
  hierarchical?: number
}) =>
  [
    "cache 13545472",
    "rss 606208",
    "dirty 12288",
    "writeback 0",
    "inactive_file 151552",
    "active_file 81920",
    `hierarchical_memory_limit ${file.hierarchical ?? "9223372036854771712"}`,
    "hierarchical_memsw_limit 9223372036854771712",
    `total_dirty ${file.dirty ?? 0}`,
    "total_writeback 0",
    `total_inactive_file ${file.inactive ?? 0}`,
    `total_active_file ${file.active ?? 0}`,
    "",
  ].join("\n")

const dirs: string[] = []
/** a directory with these files (path → content) */
function tree(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-memory-"))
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

/** a fake /proc: 16 GB with 12 GB available, 100 MB of own anonymous memory */
const proc = (cgroup: string, more: Record<string, string> = {}) =>
  tree({
    "self/cgroup": cgroup,
    "self/status": status(100),
    meminfo: meminfo(16384, 12288),
    "pressure/memory": psi(20013),
    ...more,
  })

/** a cgroup v2 level's files */
const v2Level = (
  dir: string,
  level: { max?: number; high?: number; current: number; stat?: string },
) => ({
  [`${dir}memory.max`]: `${level.max ?? "max"}\n`,
  [`${dir}memory.high`]: `${level.high ?? "max"}\n`,
  [`${dir}memory.current`]: `${level.current}\n`,
  [`${dir}memory.stat`]: level.stat ?? v2Stat({}),
})
/** a cgroup v1 level's files */
const v1Level = (dir: string, level: { limit?: number; usage: number; stat?: string }) => ({
  [`${dir}memory.limit_in_bytes`]: `${level.limit ?? "9223372036854771712"}\n`,
  [`${dir}memory.usage_in_bytes`]: `${level.usage}\n`,
  [`${dir}memory.stat`]: level.stat ?? v1Stat({}),
})

const linux = { platform: "linux" as const, env: {} }

describe("memory signal parsers", () => {
  it("parses /proc/meminfo and /proc/self/status", () => {
    expect(parseMeminfo(meminfo(16087, 13546))).toEqual({ totalMb: 16087, availableMb: 13546 })
    expect(parseMeminfo("MemTotal:       16473316 kB\nMemFree:  1000 kB\n")).toBeUndefined()
    expect(parseStatusRssAnonMb(status(80))).toBe(80)
    expect(parseStatusRssAnonMb("Name:\tkthreadd\n")).toBeUndefined()
  })

  it("parses cgroup limits: 'max' and 2^60 or more are none", () => {
    expect(parseCgroupLimit("max\n")).toBe(Infinity)
    expect(parseCgroupLimit("9223372036854771712\n")).toBe(Infinity)
    expect(parseCgroupLimit(`${2 ** 60}`)).toBe(Infinity)
    expect(parseCgroupLimit(`${2 ** 60 - 4096}`)).toBe(2 ** 60 - 4096)
    expect(parseCgroupLimit("14338371584\n")).toBe(14338371584)
    expect(parseCgroupLimit("")).toBeNaN()
    expect(parseCgroupLimit("garbage")).toBeNaN()
  })

  it("parses cgroup v1 memory.stat: the total_* keys and the hierarchical limit", () => {
    expect(
      parseCgroupStat(
        v1Stat({
          active: 178343936,
          inactive: 219860992,
          dirty: 3678208,
          hierarchical: 14338371584,
        }),
        "v1",
      ),
    ).toEqual({
      activeFile: 178343936,
      inactiveFile: 219860992,
      dirty: 3678208,
      writeback: 0,
      hierarchicalLimit: 14338371584,
    })
    expect(parseCgroupStat(v1Stat({}), "v1").hierarchicalLimit).toBe(Infinity)
    // (without hierarchy: the plain keys)
    const flat = "dirty 4096\nwriteback 8192\ninactive_file 151552\nactive_file 81920\n"
    expect(parseCgroupStat(flat, "v1")).toEqual({
      activeFile: 81920,
      inactiveFile: 151552,
      dirty: 4096,
      writeback: 8192,
    })
  })

  it("parses cgroup v2 memory.stat", () => {
    const stat = v2Stat({ active: 3 * MB, inactive: 5 * MB, dirty: 4096, writeback: 8192 })
    expect(parseCgroupStat(stat, "v2")).toEqual({
      activeFile: 3 * MB,
      inactiveFile: 5 * MB,
      dirty: 4096,
      writeback: 8192,
    })
    expect(parseCgroupStat("", "v2")).toEqual({
      activeFile: 0,
      inactiveFile: 0,
      dirty: 0,
      writeback: 0,
    })
  })

  it("parses PSI's cumulative 'some' stall time", () => {
    expect(parsePsiSomeTotal(psi(20013))).toBe(20013)
    expect(parsePsiSomeTotal("full avg10=0.00 avg60=0.00 avg300=0.00 total=5\n")).toBeUndefined()
  })

  it("parses macOS's memory pressure level (sysctl kern.memorystatus_vm_pressure_level)", () => {
    expect(parsePressureLevel("1\n")).toBe("normal")
    expect(parsePressureLevel("2\n")).toBe("warn")
    expect(parsePressureLevel("4\n")).toBe("critical")
    expect(parsePressureLevel("")).toBeUndefined()
    expect(parsePressureLevel("sysctl: unknown oid\n")).toBeUndefined()
  })
})

describe("findMemoryCgroups", () => {
  it("cgroup v2: the own level and its ancestors (not the root without memory.max)", () => {
    const root = tree({
      "memory.stat": v2Stat({}),
      ...v2Level("build.slice/", { current: 0 }),
      ...v2Level("build.slice/job.scope/", { current: 0 }),
    })
    expect(findMemoryCgroups("0::/build.slice/job.scope\n", root)).toEqual([
      { version: "v2", dir: path.join(root, "build.slice/job.scope") },
      { version: "v2", dir: path.join(root, "build.slice") },
    ])
    // not visible here: the nearest ancestor that is
    expect(findMemoryCgroups("0::/build.slice/gone.scope\n", root)).toEqual([
      { version: "v2", dir: path.join(root, "build.slice") },
    ])
    // ("/.." stays in the mount)
    expect(findMemoryCgroups("0::/../build.slice\n", root)).toEqual([
      { version: "v2", dir: path.join(root, "build.slice") },
    ])
  })

  it("cgroup v1: the memory controller's path, else its nearest existing ancestor, else the mount", () => {
    const root = tree({
      ...v1Level("memory/", { usage: 0 }),
      ...v1Level("memory/process_api/abc/", { usage: 0 }),
      "memory/process_api/abc/notify_on_release": "0\n",
    })
    // hybrid: the v1 memory controller wins over the v2 hierarchy
    const cgroup = "9:name=systemd:/\n4:memory:/process_api/abc/claude-code-bash\n1:cpu:/\n0::/\n"
    expect(findMemoryCgroups(cgroup, root)).toEqual([
      { version: "v1", dir: path.join(root, "memory/process_api/abc") },
      { version: "v1", dir: path.join(root, "memory") },
    ])
    // e.g. a container that sees only its own part of the hierarchy
    expect(findMemoryCgroups("6:cpu,memory:/docker/0123\n", root)).toEqual([
      { version: "v1", dir: path.join(root, "memory") },
    ])
    expect(findMemoryCgroups("1:cpu:/\n", root)).toEqual([])
    expect(findMemoryCgroups("", root)).toEqual([])
  })
})

describe("createMemorySampler (Linux)", () => {
  it("cgroup v2: the lowest headroom of every level – a parent's limit counts its other processes", () => {
    const cgroupRoot = tree({
      "memory.stat": v2Stat({}),
      // 4 GB for the slice, 3 GB in use (2 GB by other processes)
      ...v2Level("build.slice/", { max: 4 * GB, current: 3 * GB }),
      ...v2Level("build.slice/job.scope/", { current: 1 * GB }),
      "build.slice/job.scope/memory.pressure": psi(777),
    })
    const procRoot = proc("0::/build.slice/job.scope\n")
    const sample = createMemorySampler({ ...linux, procRoot, cgroupRoot }).sample()
    expect(sample).toMatchObject({
      availMb: 1024,
      ownMb: 100,
      limitMb: 4096,
      // the own cgroup's pressure
      psiSomeUs: 777,
      ageMs: 0,
      source: "cgroup-v2",
    })
    expect(sample.t).toBeGreaterThan(0)
  })

  it("cgroup v2: memory.high below memory.max is the limit", () => {
    const cgroupRoot = tree(v2Level("job.scope/", { max: 8 * GB, high: 2 * GB, current: 1 * GB }))
    const procRoot = proc("0::/job.scope\n")
    expect(createMemorySampler({ ...linux, procRoot, cgroupRoot }).sample()).toMatchObject({
      availMb: 1024,
      limitMb: 2048,
      // (no memory.pressure: the system's)
      psiSomeUs: 20013,
      source: "cgroup-v2",
    })
  })

  it('cgroup v2: "0::/" – the root of a container\'s namespace', () => {
    const cgroupRoot = tree(v2Level("", { max: 1 * GB, current: 512 * MB }))
    const procRoot = proc("0::/\n")
    expect(createMemorySampler({ ...linux, procRoot, cgroupRoot }).sample()).toMatchObject({
      availMb: 512,
      limitMb: 1024,
      source: "cgroup-v2",
    })
  })

  it("MemAvailable when it is lower, or without a cgroup limit", () => {
    const cgroupRoot = tree(v2Level("job.scope/", { max: 15 * GB, current: 1 * GB }))
    const limited = proc("0::/job.scope\n")
    expect(createMemorySampler({ ...linux, procRoot: limited, cgroupRoot }).sample()).toMatchObject(
      {
        availMb: 12288,
        limitMb: 15360,
        source: "cgroup-v2",
      },
    )
    const unlimited = tree(v2Level("job.scope/", { current: 1 * GB }))
    expect(
      createMemorySampler({ ...linux, procRoot: limited, cgroupRoot: unlimited }).sample(),
    ).toMatchObject({ availMb: 12288, limitMb: 16384, source: "meminfo" })
  })

  it("cgroup v1: the nearest existing ancestor of the own path, and the mount's hierarchical limit", () => {
    const stat = v1Stat({ active: 0, inactive: 256 * MB })
    const cgroupRoot = tree({
      ...v1Level("memory/", { usage: 10 * GB }),
      ...v1Level("memory/process_api/abc/", { limit: 2 * GB, usage: 1.5 * GB, stat }),
    })
    const procRoot = proc("4:memory:/process_api/abc/claude-code-bash\n0::/\n")
    // 2 GB − (1.5 GB − 256 MB clean page cache)
    expect(createMemorySampler({ ...linux, procRoot, cgroupRoot }).sample()).toMatchObject({
      availMb: 768,
      limitMb: 2048,
      psiSomeUs: 20013,
      source: "cgroup-v1",
    })
    // only the mount is visible – the limit of an ancestor that isn't (memory.limit_in_bytes: none)
    const container = tree(
      v1Level("memory/", { usage: 512 * MB, stat: v1Stat({ hierarchical: 1 * GB }) }),
    )
    expect(
      createMemorySampler({
        ...linux,
        procRoot: proc("4:memory:/docker/0123\n"),
        cgroupRoot: container,
      }).sample(),
    ).toMatchObject({ availMb: 512, limitMb: 1024, source: "cgroup-v1" })
  })

  it("counts page cache as free: active or inactive, also dirty (the build's own output)", () => {
    const stat = v2Stat
    const cgroupRoot = tree(
      v2Level("job.scope/", { max: 4 * GB, current: 3 * GB, stat: stat({ inactive: 1 * GB }) }),
    )
    const sampler = createMemorySampler({ ...linux, procRoot: proc("0::/job.scope\n"), cgroupRoot })
    const statFile = path.join(cgroupRoot, "job.scope/memory.stat")
    expect(sampler.sample().availMb).toBe(2048)
    // a file read again: its pages become active – still reclaimable
    fs.writeFileSync(statFile, stat({ active: 768 * MB, inactive: 256 * MB }))
    expect(sampler.sample().availMb).toBe(2048)
    // dirty pages and pages under writeback: reclaimable once written back, as MemAvailable counts
    // them – the HTML a build writes would else look like memory other processes took
    fs.writeFileSync(
      statFile,
      stat({ active: 768 * MB, inactive: 256 * MB, dirty: 128 * MB, writeback: 64 * MB }),
    )
    expect(sampler.sample().availMb).toBe(2048)
    // (anonymous memory grew: less is free)
    fs.writeFileSync(statFile, stat({ inactive: 64 * MB, dirty: 128 * MB }))
    expect(sampler.sample().availMb).toBe(1024 + 64)
    // over the limit (memory.high can be exceeded): nothing
    fs.writeFileSync(path.join(cgroupRoot, "job.scope/memory.current"), `${5 * GB}\n`)
    expect(sampler.sample().availMb).toBe(0)
  })

  it("never throws when files vanish: a level without its files is skipped", () => {
    const cgroupRoot = tree({
      ...v2Level("build.slice/", { max: 4 * GB, current: 3 * GB }),
      ...v2Level("build.slice/job.scope/", { max: 2 * GB, current: 1536 * MB }),
    })
    const procRoot = proc("0::/build.slice/job.scope\n")
    // (limitsMs: the limits are read for every sample)
    const sampler = createMemorySampler({ ...linux, procRoot, cgroupRoot, limitsMs: 0 })
    expect(sampler.sample().availMb).toBe(512)
    fs.rmSync(path.join(cgroupRoot, "build.slice/job.scope/memory.stat"))
    expect(sampler.sample()).toMatchObject({ availMb: 1024, source: "cgroup-v2" })
    fs.writeFileSync(path.join(cgroupRoot, "build.slice/memory.max"), "garbage\n")
    expect(sampler.sample()).toMatchObject({ availMb: 12288, source: "meminfo" })
    fs.rmSync(cgroupRoot, { recursive: true })
    fs.rmSync(procRoot, { recursive: true })
    const sample = sampler.sample()
    expect(sample.source).toBe("os")
    expect(sample.availMb).toBeGreaterThanOrEqual(0)
    expect(sample.ownMb).toBeGreaterThan(0)
    expect(sample.limitMb).toBeGreaterThan(0)
    expect(sample.psiSomeUs).toBeUndefined()
    // (nothing to find at all)
    expect(() => createMemorySampler({ ...linux, procRoot, cgroupRoot }).sample()).not.toThrow()
  })
})

describe("cgroup levels and limits are found once in a while (Linux)", () => {
  afterEach(() => vi.restoreAllMocks())

  it("usage is read for every sample, the limits and the levels when they are older than limitsMs", () => {
    const cgroupRoot = tree({
      ...v2Level("build.slice/", { current: 1 * GB }),
      ...v2Level("build.slice/job.scope/", { max: 4 * GB, current: 1 * GB }),
      ...v2Level("other.scope/", { max: 2 * GB, current: 1 * GB }),
    })
    const procRoot = proc("0::/build.slice/job.scope\n")
    const options = { ...linux, procRoot, cgroupRoot }
    const max = path.join(cgroupRoot, "build.slice/job.scope/memory.max")
    const current = path.join(cgroupRoot, "build.slice/job.scope/memory.current")
    const cached = createMemorySampler({ ...options, limitsMs: 60_000 })
    const following = createMemorySampler({ ...options, limitsMs: 0 })
    expect(cached.sample()).toMatchObject({ availMb: 3072, limitMb: 4096 })
    // usage: at once, whatever the limits' age
    fs.writeFileSync(current, `${2 * GB}\n`)
    expect(cached.sample()).toMatchObject({ availMb: 2048, limitMb: 4096 })
    // a limit that changed: when the limits are read again
    fs.writeFileSync(max, `${3 * GB}\n`)
    expect(cached.sample()).toMatchObject({ availMb: 2048, limitMb: 4096 })
    expect(following.sample()).toMatchObject({ availMb: 1024, limitMb: 3072 })
    // the process moved to another cgroup: when that is looked up again
    fs.writeFileSync(path.join(procRoot, "self/cgroup"), "0::/other.scope\n")
    expect(cached.sample()).toMatchObject({ availMb: 2048, limitMb: 4096 })
    expect(following.sample()).toMatchObject({ availMb: 1024, limitMb: 2048 })
    // (a single sample of other options than the process's has nothing to reuse: all read now)
    expect(sampleMemoryOnce(options)).toMatchObject({ availMb: 1024, limitMb: 2048 })
  })

  it("the default age of a limit is a second, and a move is seen within 30", () => {
    vi.useFakeTimers({ toFake: ["performance"] })
    try {
      const cgroupRoot = tree({
        ...v2Level("job.scope/", { max: 4 * GB, current: 1 * GB }),
        ...v2Level("other.scope/", { max: 3 * GB, current: 1 * GB }),
      })
      const procRoot = proc("0::/job.scope\n")
      const sampler = createMemorySampler({ ...linux, procRoot, cgroupRoot })
      expect(sampler.sample().limitMb).toBe(4096)
      fs.writeFileSync(path.join(cgroupRoot, "job.scope/memory.max"), `${2 * GB}\n`)
      fs.writeFileSync(path.join(procRoot, "self/cgroup"), "0::/other.scope\n")
      vi.advanceTimersByTime(999)
      expect(sampler.sample().limitMb).toBe(4096)
      vi.advanceTimersByTime(1)
      expect(sampler.sample().limitMb).toBe(2048)
      vi.advanceTimersByTime(28_999)
      expect(sampler.sample().limitMb).toBe(2048)
      vi.advanceTimersByTime(1)
      expect(sampler.sample().limitMb).toBe(3072)
    } finally {
      vi.useRealTimers()
    }
  })

  it("a file that can't be read once hides no limit: what was read stays, and is read again", () => {
    vi.useFakeTimers({ toFake: ["performance"] })
    try {
      const cgroupRoot = tree({
        ...v2Level("job.scope/", { max: 2 * GB, current: 1 * GB }),
        "job.scope/memory.pressure": psi(777),
      })
      const procRoot = proc("0::/job.scope\n")
      const sampler = createMemorySampler({ ...linux, procRoot, cgroupRoot })
      const limited = { availMb: 1024, limitMb: 2048, psiSomeUs: 777, source: "cgroup-v2" }
      expect(sampler.sample()).toMatchObject(limited)
      // (as when the process has too many files open)
      const failing = (name: string) => {
        const read = fs.readFileSync
        return vi.spyOn(fs, "readFileSync").mockImplementation(((file: any, ...rest: any[]) => {
          if (String(file).endsWith(name)) throw new Error("EMFILE")
          return (read as any)(file, ...rest)
        }) as typeof fs.readFileSync)
      }
      for (const name of ["memory.high", "cgroup", "memory.pressure"]) {
        vi.advanceTimersByTime(30_000)
        const spy = failing(name)
        // (the pressure is read for every sample: none this once – from the same file afterwards)
        const sample = sampler.sample()
        expect(sample).toMatchObject({ availMb: 1024, limitMb: 2048, source: "cgroup-v2" })
        expect(sample.psiSomeUs).toBe(name === "memory.pressure" ? undefined : 777)
        spy.mockRestore()
        const read = vi.spyOn(fs, "readFileSync")
        expect(sampler.sample()).toMatchObject(limited)
        // read again at once, not a second (or 30) later
        expect(read.mock.calls.some(([file]) => String(file).endsWith(name))).toBe(true)
        read.mockRestore()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("a sample between two looks reads no limit, and nothing of a level without one", () => {
    const cgroupRoot = tree({
      ...v2Level("a.slice/", { current: 1 * GB }),
      ...v2Level("a.slice/b.slice/", { max: 4 * GB, current: 1 * GB }),
      ...v2Level("a.slice/b.slice/job.scope/", { current: 1 * GB }),
    })
    const procRoot = proc("0::/a.slice/b.slice/job.scope\n")
    const sampler = createMemorySampler({ ...linux, procRoot, cgroupRoot, limitsMs: 60_000 })
    sampler.sample()
    const read = vi.spyOn(fs, "readFileSync")
    const exists = vi.spyOn(fs, "existsSync")
    expect(sampler.sample()).toMatchObject({ availMb: 3072, limitMb: 4096, psiSomeUs: 20013 })
    const files = read.mock.calls.map(([file]) =>
      path.relative(os.tmpdir(), String(file)).split(path.sep).slice(1).join("/"),
    )
    expect(files.sort()).toEqual([
      "a.slice/b.slice/memory.current",
      "a.slice/b.slice/memory.stat",
      "meminfo",
      "pressure/memory",
      "self/status",
    ])
    expect(exists).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === "linux")(
    "samplers and single samples of this process's memory share what was found",
    () => {
      const found = () => read.mock.calls.filter(([file]) => file === "/proc/self/cgroup").length
      // (limits older than nothing: found now, whatever ran before)
      sampleMemoryOnce({ maxAgeMs: 0 })
      const read = vi.spyOn(fs, "readFileSync")
      const a = createMemorySampler()
      const b = createMemorySampler({ env: process.env })
      const first = a.sample()
      b.sample()
      expect(sampleMemoryOnce().source).toBe(first.source)
      expect(found()).toBe(0)
      // (asked for: read now)
      sampleMemoryOnce({ maxAgeMs: 0 })
      expect(found()).toBe(1)
      // another env, or another place to read from: a sampler of its own
      createMemorySampler({ env: {} }).sample()
      expect(found()).toBe(2)
      a.close()
      b.close()
      b.close()
    },
  )
})

describe("GOATLY_TEST_MEMORY", () => {
  it("parses steps: pages queried → capacity (MB)", () => {
    expect(parseTestMemory("0:16000,200:3000,400:16000")).toEqual([
      [0, 16000],
      [200, 3000],
      [400, 16000],
    ])
    expect(parseTestMemory(" 400:16000, 0:16000 ,200:3000,x:1,5:,:7,1:2:3")).toEqual([
      [0, 16000],
      [200, 3000],
      [400, 16000],
    ])
    expect(parseTestMemory("8000")).toEqual([[0, 8000]])
    expect(parseTestMemory("")).toEqual([])
  })

  it("capacityAt: a step function from the largest key <= queried", () => {
    const steps = parseTestMemory("0:16000,200:3000,400:16000")
    expect([0, 199, 200, 399, 400, 10_000].map((queried) => capacityAt(steps, queried))).toEqual([
      16000, 16000, 3000, 3000, 16000, 16000,
    ])
    expect(capacityAt([[100, 5000]], 0)).toBe(5000)
    expect(capacityAt([], 0)).toBe(Infinity)
  })

  it("availMb is the capacity less the own memory, on every OS", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const sampler = createMemorySampler({
        platform,
        env: { GOATLY_TEST_MEMORY: "0:16000,200:3000,400:16000" },
      })
      const sample = sampler.sample({ queried: 250 })
      expect(sample).toMatchObject({ limitMb: 16000, ageMs: 0, source: "test" })
      expect(sample.ownMb).toBeGreaterThan(0)
      expect(sample.availMb).toBeCloseTo(3000 - sample.ownMb, 0)
      expect(sample.psiSomeUs).toBeUndefined()
      expect(sampler.sample().availMb).toBeGreaterThan(15000)
      sampler.close()
    }
    const small = sampleMemoryOnce({ env: { GOATLY_TEST_MEMORY: "0:1" } })
    expect(small).toMatchObject({ availMb: 0, source: "test" })
  })
})

describe("sampleMemoryOnce (this machine)", () => {
  it("returns sane numbers, cheaply", () => {
    const sample = sampleMemoryOnce({ env: {} })
    expect(sample.availMb).toBeGreaterThan(0)
    expect(sample.availMb).toBeLessThanOrEqual(sample.limitMb + 1)
    expect(sample.limitMb).toBeLessThanOrEqual(os.totalmem() / MB + 1)
    expect(sample.ownMb).toBeGreaterThan(0)
    if (process.platform === "linux") expect(sample.source).toMatch(/^(cgroup-v[12]|meminfo)$/)

    const sampler = createMemorySampler({ env: {} })
    sampler.sample()
    const start = performance.now()
    for (let i = 0; i < 100; i++) sampler.sample()
    const perSampleMs = (performance.now() - start) / 100
    sampler.close()
    expect(perSampleMs).toBeLessThan(1)
  })

  it.runIf(process.platform !== "darwin")(
    "macOS without vm_stat: os.freemem(), and close() stops the background loop",
    async () => {
      const sampler = createMemorySampler({ platform: "darwin", env: {} })
      const sample = sampler.sample()
      expect(sample.source).toBe("os")
      expect(sample.availMb).toBeGreaterThan(0)
      sampler.close()
      await new Promise((resolve) => setTimeout(resolve, 50))
    },
  )
})
