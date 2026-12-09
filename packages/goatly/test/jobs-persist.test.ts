import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Completed jobs are kept between builds (actions/job-store.ts): each "process" below gets fresh
// modules (no in-memory state) on the same .cache.
describe("createJobV2 across builds", () => {
  let dir: string
  let cacheDir: string
  let input: string
  let outputDir: string
  let calls: string
  let current: Awaited<ReturnType<typeof start>> | undefined

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-jobs-"))
    cacheDir = path.join(dir, ".cache")
    input = path.join(dir, "image.png")
    outputDir = path.join(dir, "public", "static", "abc")
    calls = path.join(dir, "calls.txt")
    fs.writeFileSync(input, "pixels")
    fs.mkdirSync(path.join(dir, "plugin"))
    fs.writeFileSync(
      path.join(dir, "plugin", "gatsby-worker.js"),
      `const fs = require("node:fs")
const path = require("node:path")
exports.IMAGE_PROCESSING = async ({ inputPaths, outputDir, args }) => {
  fs.appendFileSync(args.calls, "x")
  fs.mkdirSync(outputDir, { recursive: true })
  const src = inputPaths[0].path
  const data = fs.statSync(src).isDirectory() ? fs.readdirSync(src).join() : fs.readFileSync(src)
  fs.writeFileSync(path.join(outputDir, "out.png"), data)
  return { width: args.width, digest: inputPaths[0].contentDigest }
}
`,
    )
  })
  afterEach(async () => {
    await current?.stop()
    current = undefined
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function start() {
    vi.resetModules()
    // (modules that handle the exit of their process add a listener each time they are loaded)
    const exitListeners = process.listeners("exit")
    const cache = await import("../src/node/cache")
    cache.setCacheRoot(cacheDir)
    cache.startCacheRun()
    const { store } = await import("../src/node/redux")
    store.getState().flattenedPlugins.push({
      name: "test-plugin",
      version: "1.0.0",
      resolve: path.join(dir, "plugin"),
      gatsbyWorkerPath: path.join(dir, "plugin", "gatsby-worker.js"),
    } as any)
    const jobs = await import("../src/node/actions/jobs")
    const jobStore = await import("../src/node/actions/job-store")
    const pruned = await jobStore.pruneCompletedJobs()
    let stopped = false
    return {
      pruned,
      run: (width = 100) =>
        jobs.createJobV2(
          { name: "IMAGE_PROCESSING", inputPaths: [input], outputDir, args: { width, calls } },
          { name: "test-plugin" },
        ),
      /** the end of the build: its cache writes become permanent with its nodes (`commit`) */
      async stop(commit = true) {
        if (stopped) return
        stopped = true
        await jobs.waitUntilAllJobsComplete()
        if (commit) await cache.commitCacheRun()
        else cache.persistCaches()
        cache.closeCaches()
        // the process exits
        for (const listener of process.listeners("exit"))
          if (!exitListeners.includes(listener)) process.removeListener("exit", listener)
      },
    }
  }

  /** a build: runs the job, returns its result */
  async function build(width?: number) {
    current = await start()
    const result = await current.run(width)
    await current.stop()
    return result
  }
  const callCount = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").length : 0)

  it("reuses a job completed in an earlier build", async () => {
    const first = await build()
    expect(callCount()).toBe(1)
    expect(await build()).toEqual(first)
    expect(callCount()).toBe(1)
  })

  it("runs the job again when its output directory is gone", async () => {
    await build()
    fs.rmSync(outputDir, { recursive: true })
    await build()
    expect(callCount()).toBe(2)
    expect(fs.existsSync(path.join(outputDir, "out.png"))).toBe(true)
  })

  it("runs the job again when an input's content changed, not when it was only touched", async () => {
    await build()
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(input, later, later)
    await build()
    expect(callCount()).toBe(1)
    fs.writeFileSync(input, "other pixels")
    const changed = await build()
    expect(callCount()).toBe(2)
    expect(fs.readFileSync(path.join(outputDir, "out.png"), "utf8")).toBe("other pixels")
    // (the changed job's record replaced the earlier one)
    expect(await build()).toEqual(changed)
    expect(callCount()).toBe(2)
  })

  it("does not reuse a record the build that wrote it did not commit", async () => {
    current = await start()
    await current.run()
    await current.stop(false)
    await build()
    expect(callCount()).toBe(2)
  })

  it("runs a job once per build for the same digest", async () => {
    current = await start()
    const results = await Promise.all([current.run(), current.run()])
    expect(results[0]).toEqual(results[1])
    expect(callCount()).toBe(1)
  })

  it("deletes the records superseded by the same job with other args", async () => {
    await build(100)
    await build(200)
    current = await start()
    // (width 100's record: width 200 was used in a later build)
    expect(current.pruned).toBe(1)
    await current.run(200)
    await current.stop()
    expect(callCount()).toBe(2)
    await build(100)
    expect(callCount()).toBe(3)
  })

  it("keeps neither a job whose input is a directory nor one whose input can't be read", async () => {
    fs.rmSync(input)
    fs.mkdirSync(input)
    await build()
    await build()
    expect(callCount()).toBe(2)
    fs.rmSync(input, { recursive: true })
    fs.writeFileSync(input, "pixels")
    const emfile = vi.spyOn(fs, "createReadStream").mockImplementation((() => {
      throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" })
    }) as any)
    try {
      await build()
      await build()
    } finally {
      emfile.mockRestore()
    }
    expect(callCount()).toBe(4)
    // (no record was written with a digest of the path)
    current = await start()
    expect(current.pruned).toBe(0)
    await current.run()
    await current.stop()
    expect(callCount()).toBe(5)
    await build()
    expect(callCount()).toBe(5)
  })

  it("hashes a few input files at a time", async () => {
    const { inputFileDigest } = await import("../src/node/actions/job-store")
    const original = fs.createReadStream
    let open = 0
    let most = 0
    const spy = vi.spyOn(fs, "createReadStream").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      most = Math.max(most, ++open)
      return original(...args).on("close", () => open--)
    }) as any)
    try {
      const files = Array.from({ length: 100 }, (_, i) => {
        const file = path.join(dir, `f${i}.txt`)
        fs.writeFileSync(file, `content ${i}`)
        return file
      })
      const digests = await Promise.all(files.map(inputFileDigest))
      expect(new Set(digests).size).toBe(100)
      expect(digests.every((d) => typeof d === "string")).toBe(true)
      expect(most).toBeLessThanOrEqual(8)
    } finally {
      spy.mockRestore()
    }
  })

  it("deletes the records of jobs whose inputs are gone", async () => {
    await build()
    await build(200)
    expect(callCount()).toBe(2)
    fs.rmSync(input)
    current = await start()
    expect(current.pruned).toBe(2)
    await current.stop()
    fs.writeFileSync(input, "pixels")
    await build()
    expect(callCount()).toBe(3)
  })
})
