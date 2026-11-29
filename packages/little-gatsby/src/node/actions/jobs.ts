import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { store } from "../redux"
import { reporter } from "../reporter"
import { createContentDigest } from "../utils/content-digest"
import { importModule, normalizeModuleExports } from "../loader/import-module"
import type { Job } from "../types"

const pending = new Set<Promise<unknown>>()
const inFlight = new Map<string, Promise<unknown>>()
const workerModules = new Map<string, Promise<Record<string, any>>>()
/** the failures of jobs that ran (reported here); others – e.g. a plugin without a gatsby-worker – are not */
const reported = new WeakSet<object>()
let active = 0
const queue: Array<() => void> = []
const maxConcurrency = Math.max(1, os.availableParallelism?.() ?? os.cpus().length)

function acquire(): Promise<void> {
  if (active < maxConcurrency) {
    active++
    return Promise.resolve()
  }
  return new Promise((resolve) => queue.push(() => (active++, resolve())))
}
function release() {
  active--
  queue.shift()?.()
}

function fileDigest(file: string): string {
  try {
    const stat = fs.statSync(file)
    return createContentDigest(`${file}:${stat.size}:${stat.mtimeMs}`)
  } catch {
    return createContentDigest(file)
  }
}

export interface JobInput {
  name: string
  inputPaths: string[]
  outputDir: string
  args: Record<string, unknown>
}
export type JobPlugin = { name: string; version?: string }

/** a query worker's: runs its jobs in the main thread (see forwardJobs) */
let forward: ((job: JobInput, plugin: JobPlugin | null) => Promise<unknown>) | undefined

/**
 * Sends the jobs of this thread to another one (a query worker's to the main thread, like Gatsby's
 * worker-messaging): there they are de-duplicated across all workers and share one concurrency
 * limit – which also keeps the jobs' memory (e.g. sharp's, native) out of the workers
 */
export function forwardJobs(to: typeof forward) {
  forward = to
}

/**
 * Gatsby Jobs API v2. Jobs are executed by the plugin's `gatsby-worker` module,
 * in-process with bounded concurrency, and de-duplicated by content digest.
 */
export function createJobV2(job: JobInput, plugin?: JobPlugin | null): Promise<unknown> {
  const flattened = store.getState().flattenedPlugins.find((p) => p.name === plugin?.name)
  // (also before forwarding: a query worker has the plugins too, and rejects at once, as without
  // workers – a resolver that doesn't await the job fails the build with an unhandled rejection)
  if (!flattened?.gatsbyWorkerPath) {
    return Promise.reject(
      new Error(`Plugin "${plugin?.name}" called createJobV2 but has no gatsby-worker file`),
    )
  }
  // (the plugin by name: the main thread looks it up in its flattenedPlugins)
  if (forward) return forward(job, { name: flattened.name, version: flattened.version })
  const inputPaths = job.inputPaths.map((p) => ({
    path: path.resolve(p),
    contentDigest: fileDigest(p),
  }))
  const enhanced: Job = {
    id: "",
    name: job.name,
    inputPaths,
    outputDir: job.outputDir,
    args: job.args,
    plugin: { name: flattened.name, version: flattened.version, resolve: flattened.resolve },
    contentDigest: "",
  }
  enhanced.contentDigest = createContentDigest({
    name: job.name,
    inputPaths: inputPaths.map((p) => p.contentDigest),
    outputDir: job.outputDir,
    args: job.args,
    plugin: enhanced.plugin,
  })
  enhanced.id = enhanced.contentDigest
  const existing = inFlight.get(enhanced.contentDigest)
  if (existing) return existing
  const done = store.getState().jobsV2.complete.get(enhanced.contentDigest)
  if (done && fs.existsSync(job.outputDir)) return Promise.resolve(done.result)

  store.dispatch({ type: "CREATE_JOB_V2", plugin, payload: { job: enhanced } })
  const run = (async () => {
    await acquire()
    try {
      let modPromise = workerModules.get(flattened.gatsbyWorkerPath!)
      if (!modPromise) {
        modPromise = importModule(flattened.gatsbyWorkerPath!).then(normalizeModuleExports)
        workerModules.set(flattened.gatsbyWorkerPath!, modPromise)
      }
      const mod = await modPromise
      const fn = mod[job.name]
      if (typeof fn !== "function")
        throw new Error(`gatsby-worker of "${flattened.name}" does not export "${job.name}"`)
      const result = await fn({ inputPaths, outputDir: job.outputDir, args: job.args })
      store.dispatch({
        type: "END_JOB_V2",
        plugin,
        payload: { jobContentDigest: enhanced.contentDigest, result },
      })
      return result
    } catch (e) {
      reporter.error({
        context: { sourceMessage: `Job "${job.name}" of plugin "${flattened.name}" failed` },
        error: e,
      })
      if (e && typeof e === "object") reported.add(e)
      throw e
    } finally {
      release()
      inFlight.delete(enhanced.contentDigest)
    }
  })()
  inFlight.set(enhanced.contentDigest, run)
  pending.add(run)
  run.finally(() => pending.delete(run)).catch(() => {})
  return run
}

/** whether createJobV2 reported this failure of a job (else whoever gets the rejection does) */
export function isReportedJobError(e: unknown) {
  return !!e && typeof e === "object" && reported.has(e)
}

export function hasPendingJobs() {
  return pending.size > 0
}

export async function waitUntilAllJobsComplete() {
  while (pending.size) await Promise.allSettled(pending)
}
