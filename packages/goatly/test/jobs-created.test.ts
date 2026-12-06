import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * createJobV2 dispatches CREATE_JOB_V2 once the job's inputs are hashed (Gatsby: in createJobV2
 * itself). waitUntilJobsCreated waits for that, not for the jobs to finish: develop's /static/
 * requests wait with it, as gatsby-plugin-sharp registers its lazy images on the action.
 */
describe("waitUntilJobsCreated", () => {
  let dir: string
  let input: string
  /** the hashes of the inputs, resolved by the tests */
  let hashes: Array<(hash: string) => void>
  /** releases the jobs' worker function */
  let releaseWorker: () => void

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-jobs-created-"))
    input = path.join(dir, "image.png")
    fs.writeFileSync(input, "pixels")
    fs.mkdirSync(path.join(dir, "plugin"))
    fs.writeFileSync(
      path.join(dir, "plugin", "gatsby-worker.js"),
      `exports.WAIT = async ({ args }) => {
  await globalThis.__jobsCreatedGate
  return { v: args.v }
}
`,
    )
    hashes = []
    ;(globalThis as any).__jobsCreatedGate = new Promise<void>(
      (resolve) => (releaseWorker = resolve),
    )
  })
  afterEach(() => {
    releaseWorker()
    delete (globalThis as any).__jobsCreatedGate
    vi.doUnmock("../src/node/actions/job-store")
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function load() {
    vi.resetModules()
    vi.doMock("../src/node/actions/job-store", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/node/actions/job-store")>()),
      inputFileDigest: () => new Promise<string>((resolve) => hashes.push(resolve)),
    }))
    const { store, emitter } = await import("../src/node/redux")
    store.getState().flattenedPlugins.push({
      name: "test-plugin",
      version: "1.0.0",
      resolve: path.join(dir, "plugin"),
      gatsbyWorkerPath: path.join(dir, "plugin", "gatsby-worker.js"),
    } as any)
    const jobs = await import("../src/node/actions/jobs")
    const create = (v: number) =>
      jobs.createJobV2(
        { name: "WAIT", inputPaths: [input], outputDir: path.join(dir, "out"), args: { v } },
        { name: "test-plugin" },
      )
    return { jobs, emitter, create }
  }

  /** whether `promise` settled within a few turns of the event loop */
  async function settles(promise: Promise<unknown>) {
    let settled = false
    void promise.then(
      () => (settled = true),
      () => (settled = true),
    )
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 1))
    return settled
  }

  it("waits until CREATE_JOB_V2 is dispatched, not until the job finished", async () => {
    const { jobs, emitter, create } = await load()
    const created: number[] = []
    emitter.on("CREATE_JOB_V2", (action: any) => created.push(action.payload.job.args.v))
    expect(jobs.hasJobsBeingCreated()).toBe(false)
    const job = create(1)
    expect(jobs.hasJobsBeingCreated()).toBe(true)
    const waiting = jobs.waitUntilJobsCreated()
    expect(await settles(waiting)).toBe(false)
    expect(created).toEqual([])

    hashes[0]!("hash-1")
    await waiting
    expect(created).toEqual([1])
    expect(jobs.hasJobsBeingCreated()).toBe(false)
    // (the job itself still runs)
    expect(await settles(job)).toBe(false)
    releaseWorker()
    expect(await job).toEqual({ v: 1 })
  })

  it("waits for the jobs created before it was called, not for those created later", async () => {
    const { jobs, create } = await load()
    const first = create(1)
    const waiting = jobs.waitUntilJobsCreated()
    const second = create(2)
    hashes[0]!("hash-1")
    await waiting
    expect(jobs.hasJobsBeingCreated()).toBe(true)
    hashes[1]!("hash-2")
    await jobs.waitUntilJobsCreated()
    expect(jobs.hasJobsBeingCreated()).toBe(false)
    releaseWorker()
    await Promise.all([first, second])
  })

  it("counts a job as created when the same job is already running", async () => {
    const { jobs, create } = await load()
    const first = create(1)
    hashes[0]!("same")
    await jobs.waitUntilJobsCreated()
    const again = create(1)
    expect(jobs.hasJobsBeingCreated()).toBe(true)
    hashes[1]!("same")
    // (not until the running job finished)
    await jobs.waitUntilJobsCreated()
    expect(await settles(again)).toBe(false)
    releaseWorker()
    expect(await again).toEqual(await first)
  })

  it("counts a job as created when a listener of CREATE_JOB_V2 throws", async () => {
    const { jobs, emitter, create } = await load()
    emitter.on("CREATE_JOB_V2", () => {
      throw new Error("listener failed")
    })
    const job = create(1)
    job.catch(() => {})
    hashes[0]!("hash-1")
    await jobs.waitUntilJobsCreated()
    expect(jobs.hasJobsBeingCreated()).toBe(false)
    await expect(job).rejects.toThrow("listener failed")
  })
})
