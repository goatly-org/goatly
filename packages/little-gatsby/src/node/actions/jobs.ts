import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { store } from "../redux"
import { reporter } from "../reporter"
import { createContentDigest } from "../utils/content-digest"
import { importModule, normalizeModuleExports } from "../loader/import-module"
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
const inFlight = new Map<string, Promise<unknown>>()
const workerModules = new Map<string, Promise<Record<string, any>>>()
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

/**
 * Gatsby Jobs API v2. Jobs are executed by the plugin's `gatsby-worker` module,
 * in-process with bounded concurrency, and de-duplicated by content digest – also with the jobs
 * of earlier builds (see job-store.ts): a job that completed before resolves with its result
 * without running again, as long as its output directory still exists.
 */
export function createJobV2(
  job: { name: string; inputPaths: string[]; outputDir: string; args: Record<string, unknown> },
  plugin?: { name: string; version?: string } | null,
): Promise<unknown> {
  const flattened = store.getState().flattenedPlugins.find((p) => p.name === plugin?.name)
  if (!flattened?.gatsbyWorkerPath) {
    return Promise.reject(
      new Error(`Plugin "${plugin?.name}" called createJobV2 but has no gatsby-worker file`),
    )
  }
  const promise = (async () => {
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
    const run = runJob(enhanced, paths, persist, flattened.gatsbyWorkerPath!, plugin)
    inFlight.set(enhanced.contentDigest, run)
    run.finally(() => inFlight.delete(enhanced.contentDigest)).catch(() => {})
    return run
  })()
  pending.add(promise)
  promise.finally(() => pending.delete(promise)).catch(() => {})
  return promise
}

async function runJob(
  job: Job,
  paths: string[],
  persist: boolean,
  workerPath: string,
  plugin?: { name: string; version?: string } | null,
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
  // completed in an earlier build (or in another thread of this one)
  const record = persist ? await readJobRecord(key) : undefined
  if (record?.digest === digest && fs.existsSync(job.outputDir)) {
    end(record.result)
    indexJobRecord(indexEntry)
    return record.result
  }

  store.dispatch({ type: "CREATE_JOB_V2", plugin, payload: { job } })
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
    throw e
  } finally {
    release()
  }
}

export async function waitUntilAllJobsComplete() {
  while (pending.size) await Promise.allSettled(pending)
}
