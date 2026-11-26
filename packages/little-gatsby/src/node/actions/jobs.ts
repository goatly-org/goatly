import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteJobCreated } from "../cache"
import { store } from "../redux"
import { reporter } from "../reporter"
import { createContentDigest } from "../utils/content-digest"
import { importModule, normalizeModuleExports } from "../loader/import-module"
import type { Job } from "../types"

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

function fileDigest(file: string): string {
  try {
    const stat = fs.statSync(file)
    return createContentDigest(`${file}:${stat.size}:${stat.mtimeMs}`)
  } catch {
    return createContentDigest(file)
  }
}

/**
 * Gatsby Jobs API v2. Jobs are executed by the plugin's `gatsby-worker` module,
 * in-process with bounded concurrency, and de-duplicated by content digest.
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
  // (the plugin may name the job's output in what it writes to its cache next)
  noteJobCreated()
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

export async function waitUntilAllJobsComplete() {
  while (pending.size) await Promise.allSettled(pending)
}
