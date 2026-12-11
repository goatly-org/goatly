import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { store } from "../redux"
import { reporter } from "../reporter"
import { createContentDigest } from "../utils/content-digest"
import { importModule, normalizeModuleExports, resolveApiFile } from "../loader/import-module"
import type { Job } from "../types"
import {
  fallbackDigest,
  indexJobRecord,
  inputFileDigest,
  jobGroupKey,
  jobRecordKey,
  readJobRecord,
  writeJobRecord,
} from "./job-store"

const pending = new Set<Promise<unknown>>()
/**
 * The jobs whose CREATE_JOB_V2 isn't dispatched yet (their inputs are being hashed, or the record
 * of an earlier run read), with their output directories (see waitUntilJobsCreated)
 */
const creating = new Map<Promise<void>, string>()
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

export interface JobInput {
  name: string
  inputPaths: string[]
  outputDir: string
  args: Record<string, unknown>
}
export type JobPlugin = { name: string; version?: string; resolve?: string }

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
 * in-process with bounded concurrency, and de-duplicated by content digest – also with the jobs
 * of earlier builds (see job-store.ts): a job that completed before resolves with its result
 * without running again, as long as its output directory still exists.
 */
export function createJobV2(job: JobInput, plugin?: JobPlugin | null): Promise<unknown> {
  const flattened = jobWorker(plugin)
  // (also before forwarding: a query worker has the plugins too, and rejects at once, as without
  // workers – a resolver that doesn't await the job fails the build with an unhandled rejection)
  if (!flattened) {
    return Promise.reject(
      new Error(`Plugin "${plugin?.name}" called createJobV2 but has no gatsby-worker file`),
    )
  }
  // (the plugin by name, or by the directory it passed: the main thread looks it up again, and
  // runs the job – hashing its inputs and reusing a completed one – there)
  if (forward)
    return forward(job, {
      name: flattened.name,
      version: flattened.version,
      resolve: flattened.explicit ? flattened.resolve : undefined,
    })
  let created!: () => void
  const creation = new Promise<void>((resolve) => (created = resolve))
  creating.set(creation, path.resolve(job.outputDir))
  void creation.then(() => creating.delete(creation))
  const promise = (async () => {
    // (runJob calls `created` itself: once it dispatched CREATE_JOB_V2, or ended the job from the
    // record of an earlier run)
    let handedOver = false
    try {
      const paths = job.inputPaths.map((p) => path.resolve(p))
      const hashes = await Promise.all(paths.map(inputFileDigest))
      // (an input that can't be hashed: its job is not kept between builds)
      const persist = hashes.every((h) => h !== undefined)
      const inputPaths = paths.map((p, i) => ({
        path: p,
        contentDigest: hashes[i] ?? fallbackDigest(p),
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
      if (done && fs.existsSync(job.outputDir)) return done.result
      const run = runJob(enhanced, paths, persist, flattened.gatsbyWorkerPath, plugin, created)
      handedOver = true
      inFlight.set(enhanced.contentDigest, run)
      run.finally(() => inFlight.delete(enhanced.contentDigest)).catch(() => {})
      return run
    } finally {
      if (!handedOver) created()
    }
  })()
  pending.add(promise)
  promise.finally(() => pending.delete(promise)).catch(() => {})
  return promise
}

/**
 * The gatsby-worker that runs a plugin's jobs. Gatsby takes it from the `resolve` directory of the
 * plugin argument, which plugins usually leave to the bound action (the calling plugin), but some
 * pass explicitly: gatsby-plugin-utils' remote file resolvers (the `RemoteFile` interface that
 * source plugins like gatsby-source-contentful add to their asset types: `resize`, `gatsbyImage`,
 * `publicUrl`) dispatch their IMAGE_CDN and FILE_CDN jobs as plugin "gatsby", with `resolve` set
 * to their own jobs directory, which has the gatsby-worker. So an explicit `resolve` with a
 * gatsby-worker in it wins; otherwise the plugin is looked up by name among the site's plugins.
 */
function jobWorker(plugin?: JobPlugin | null) {
  if (plugin?.resolve) {
    const gatsbyWorkerPath = resolveApiFile(plugin.resolve, "gatsby-worker")
    if (gatsbyWorkerPath)
      return {
        name: plugin.name,
        version: plugin.version ?? "",
        resolve: plugin.resolve,
        gatsbyWorkerPath,
        explicit: true,
      }
  }
  const flattened = store.getState().flattenedPlugins.find((p) => p.name === plugin?.name)
  if (!flattened?.gatsbyWorkerPath) return undefined
  return {
    name: flattened.name,
    version: flattened.version,
    resolve: flattened.resolve,
    gatsbyWorkerPath: flattened.gatsbyWorkerPath,
    explicit: false,
  }
}

async function runJob(
  job: Job,
  paths: string[],
  persist: boolean,
  workerPath: string,
  plugin: JobPlugin | null | undefined,
  created: () => void,
): Promise<unknown> {
  const digest = job.contentDigest
  const group = {
    name: job.name,
    inputPaths: paths,
    outputDir: job.outputDir,
    plugin: job.plugin.name,
  }
  const key = jobRecordKey({ ...group, args: job.args })
  const indexEntry = { key, group: jobGroupKey(group), paths: [job.outputDir, ...paths] }
  const end = (result: unknown) =>
    store.dispatch({ type: "END_JOB_V2", plugin, payload: { jobContentDigest: digest, result } })
  try {
    // completed in an earlier build (or in another thread of this one)
    const record = persist ? await readJobRecord(key) : undefined
    if (record?.digest === digest && fs.existsSync(job.outputDir)) {
      end(record.result)
      indexJobRecord(indexEntry)
      return record.result
    }
    store.dispatch({ type: "CREATE_JOB_V2", plugin, payload: { job } })
  } finally {
    // (also when a listener of the action threw)
    created()
  }
  await acquire()
  try {
    let modPromise = workerModules.get(workerPath)
    if (!modPromise) {
      modPromise = importModule(workerPath).then(normalizeModuleExports)
      workerModules.set(workerPath, modPromise)
    }
    const mod = await modPromise
    const fn = mod[job.name]
    if (typeof fn !== "function")
      throw new Error(`gatsby-worker of "${job.plugin.name}" does not export "${job.name}"`)
    const result = await fn({
      inputPaths: job.inputPaths,
      outputDir: job.outputDir,
      args: job.args,
    })
    end(result)
    if (persist) {
      await writeJobRecord(key, { digest, result })
      indexJobRecord(indexEntry)
    }
    return result
  } catch (e) {
    reporter.error({
      context: { sourceMessage: `Job "${job.name}" of plugin "${job.plugin.name}" failed` },
      error: e,
    })
    if (e && typeof e === "object") reported.add(e)
    throw e
  } finally {
    release()
  }
}

/** whether createJobV2 reported this failure of a job (else whoever gets the rejection does) */
export function isReportedJobError(e: unknown) {
  return !!e && typeof e === "object" && reported.has(e)
}

export function hasPendingJobs() {
  return pending.size > 0
}

/** whether jobs are being created (see waitUntilJobsCreated) */
export function hasJobsBeingCreated() {
  return creating.size > 0
}

/** whether `file` is in `dir` (or below it) */
function isInside(file: string, dir: string) {
  const relative = path.relative(dir, file)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/**
 * Waits until the jobs being created are created: until their CREATE_JOB_V2 is dispatched (or they
 * ended without running), not until they finished. With `file`, only for the jobs that may write
 * it (a job writes its outputs in its outputDir). Gatsby dispatches the action in createJobV2
 * itself (it hashes the inputs synchronously), here it comes once the inputs are hashed: plugins
 * that react to it – in develop, gatsby-plugin-sharp registers its lazy images on it – may wait for
 * it with this. Jobs created meanwhile aren't waited for.
 */
export async function waitUntilJobsCreated(file?: string): Promise<void> {
  if (!creating.size) return
  const target = file === undefined ? undefined : path.resolve(file)
  const waits: Promise<void>[] = []
  for (const [creation, outputDir] of creating)
    if (target === undefined || isInside(target, outputDir)) waits.push(creation)
  if (waits.length) await Promise.all(waits)
}

export async function waitUntilAllJobsComplete() {
  while (pending.size) await Promise.allSettled(pending)
}
