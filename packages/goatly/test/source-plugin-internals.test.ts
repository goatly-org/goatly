import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GatsbyIterable } from "../src/node/compat/datastore-shim"

// Gatsby internals that source plugins with remote assets use (gatsby-source-contentful, through
// gatsby-plugin-utils' RemoteFile polyfill too); test/contentful.e2e.test.ts covers them in a build.

describe("GatsbyIterable (gatsby/dist/datastore)", () => {
  function* numbers() {
    yield* [1, 2, 3, 4]
  }

  it("can be iterated again and again, also after a slice of it was read", () => {
    const it = new GatsbyIterable(numbers)
    // (what gatsby-source-contentful does: the first node of a type, then all of them)
    expect(Array.from(it.slice(0, 1))).toEqual([1])
    expect(Array.from(it)).toEqual([1, 2, 3, 4])
    expect(Array.from(it)).toEqual([1, 2, 3, 4])
  })

  it("has Gatsby's helpers", () => {
    const it = new GatsbyIterable(numbers)
    expect(Array.from(it.slice(1, 3))).toEqual([2, 3])
    expect(Array.from(it.slice(2))).toEqual([3, 4])
    expect(Array.from(it.map((n, i) => n * 10 + i))).toEqual([10, 21, 32, 43])
    expect(Array.from(it.filter((n) => n % 2 === 0))).toEqual([2, 4])
    expect(Array.from(it.concat(["x"]))).toEqual([1, 2, 3, 4, "x"])
    const seen: number[] = []
    it.forEach((n) => seen.push(n))
    expect(seen).toEqual([1, 2, 3, 4])
    expect(() => it.slice(2, 1)).toThrow()
  })
})

describe("createJobV2 with an explicit plugin directory", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-job-resolve-"))
    fs.mkdirSync(path.join(dir, "jobs"))
    fs.writeFileSync(
      path.join(dir, "jobs", "gatsby-worker.js"),
      `exports.IMAGE_CDN = async ({ outputDir, args }) => ({ outputDir, width: args.width })\n`,
    )
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("runs the gatsby-worker of the `resolve` directory it is given (not a site plugin)", async () => {
    vi.resetModules()
    const cache = await import("../src/node/cache")
    cache.setCacheRoot(path.join(dir, ".cache"))
    cache.startCacheRun()
    const { createJobV2, waitUntilAllJobsComplete } = await import("../src/node/actions/jobs")
    const outputDir = path.join(dir, "public", "_gatsby", "image")
    // (as gatsby-plugin-utils' RemoteFile resolvers dispatch their jobs)
    const result = await createJobV2(
      { name: "IMAGE_CDN", inputPaths: [], outputDir, args: { width: 1200 } },
      { name: "gatsby", version: "5.16.0", resolve: path.join(dir, "jobs") },
    )
    expect(result).toEqual({ outputDir, width: 1200 })
    // without a gatsby-worker there (and no site plugin of that name): rejected as before
    await expect(
      createJobV2(
        { name: "IMAGE_CDN", inputPaths: [], outputDir, args: {} },
        { name: "gatsby", resolve: dir },
      ),
    ).rejects.toThrow(/has no gatsby-worker file/)
    await waitUntilAllJobsComplete()
    cache.closeCaches()
  })
})

describe("setPluginStatus across runs", () => {
  let cacheDir: string
  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-plugin-status-"))
  })
  afterEach(() => fs.rmSync(cacheDir, { recursive: true, force: true }))

  /** a "process": fresh modules on the same .cache */
  async function start(onPreInit?: Record<string, unknown>, nodesRestored = true) {
    vi.resetModules()
    const cache = await import("../src/node/cache")
    cache.setCacheRoot(cacheDir)
    cache.startCacheRun()
    const { store } = await import("../src/node/redux")
    const { getActionsForApi } = await import("../src/node/actions")
    const { restorePluginStatus } = await import("../src/node/plugin-status")
    // (onPreInit runs before the cache is initialized and the status restored)
    if (onPreInit)
      getActionsForApi("onPreInit", { name: "gatsby-plugin-early" } as any).setPluginStatus(
        onPreInit,
      )
    await restorePluginStatus({ nodesRestored })
    const actions = getActionsForApi("sourceNodes", { name: "gatsby-source-test" } as any)
    return { cache, store, actions }
  }

  it("restores the status of the last run that persisted its nodes", async () => {
    let run = await start()
    expect(run.store.getState().status.plugins).toEqual({})
    run.actions.setPluginStatus({ token: "a" })
    run.actions.setPluginStatus({ other: 1 })
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start()
    expect(run.store.getState().status.plugins).toEqual({
      "gatsby-source-test": { token: "a", other: 1 },
    })
    // a run that stops before it persists its nodes: its status is reverted with its caches
    run.actions.setPluginStatus({ token: "b" })
    run.cache.persistCaches()
    run.cache.closeCaches()

    run = await start()
    expect(run.store.getState().status.plugins["gatsby-source-test"]?.token).toBe("a")
    run.cache.closeCaches()
  })

  it("does not restore the status when the nodes were not restored", async () => {
    // (a datastore without load(): it starts empty, the plugin caches are kept)
    let run = await start()
    run.actions.setPluginStatus({ token: "a" })
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start(undefined, false)
    expect(run.store.getState().status.plugins).toEqual({})
    run.actions.setPluginStatus({ token: "b" })
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start()
    expect(run.store.getState().status.plugins["gatsby-source-test"]?.token).toBe("b")
    run.cache.closeCaches()
  })

  it("merges a status set before the restore over the restored one", async () => {
    let run = await start()
    run.actions.setPluginStatus({ token: "a" })
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start({ ready: true })
    expect(run.store.getState().status.plugins).toEqual({
      "gatsby-source-test": { token: "a" },
      "gatsby-plugin-early": { ready: true },
    })
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start()
    expect(run.store.getState().status.plugins).toEqual({
      "gatsby-source-test": { token: "a" },
      "gatsby-plugin-early": { ready: true },
    })
    run.cache.closeCaches()
  })
})
