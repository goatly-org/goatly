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
})

describe("setPluginStatus across runs", () => {
  let cacheDir: string
  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-plugin-status-"))
  })
  afterEach(() => fs.rmSync(cacheDir, { recursive: true, force: true }))

  /** a "process": fresh modules on the same .cache */
  async function start({ nodesRestored = true, onPreInit = undefined as object | undefined } = {}) {
    vi.resetModules()
    const cache = await import("../src/node/cache")
    cache.setCacheRoot(cacheDir)
    cache.startCacheRun()
    const { store } = await import("../src/node/redux")
    const { getActionsForApi } = await import("../src/node/actions")
    const { restorePluginStatus } = await import("../src/node/plugin-status")
    // (onPreInit runs before the cache is initialized and the status restored)
    if (onPreInit)
      getActionsForApi("onPreInit", { name: "gatsby-source-test" } as any).setPluginStatus(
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

    run = await start({ nodesRestored: false })
    expect(run.store.getState().status.plugins).toEqual({})
    run.actions.setPluginStatus({ token: "b" })
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start()
    expect(run.store.getState().status.plugins["gatsby-source-test"]?.token).toBe("b")
    run.cache.closeCaches()
  })

  it("merges a status set in onPreInit over the restored one, and keeps it", async () => {
    let run = await start()
    run.actions.setPluginStatus({ token: "a", other: 1 })
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start({ onPreInit: { token: "early" } })
    const merged = { "gatsby-source-test": { token: "early", other: 1 } }
    expect(run.store.getState().status.plugins).toEqual(merged)
    await run.cache.commitCacheRun()
    run.cache.closeCaches()

    run = await start()
    expect(run.store.getState().status.plugins).toEqual(merged)
    run.cache.closeCaches()
  })
})
