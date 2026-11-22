import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DevframeDefinition } from "devframe"
import type { DataStore } from "little-gatsby/node"
import type { Plugin } from "vite"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import type { Node } from "../../little-gatsby/src/node/types"
import { createDatastoreDevframe } from "../src/devframe"
import { datastoreInspector } from "../src/index"
import { ID, RPC, STATE_KEY, type LiveState, type SourceInfo } from "../src/protocol"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-devtools-plugin-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)

function node(id: string, type: string): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id } }
}

interface FakeRegistration {
  name: string
  type?: string
  jsonSerializable?: boolean
  handler: (...args: any[]) => unknown
}

/** the parts of the DevTools node context the plugin uses (install runs the setup like the hub) */
function fakeContext(plugins: Array<Partial<Plugin>>, install?: (d: DevframeDefinition) => void) {
  const warnings: string[] = []
  const functions = new Map<string, FakeRegistration>()
  const states = new Map<string, { value: any; mutations: number }>()
  const installs: Array<{ definition: DevframeDefinition; options: unknown }> = []
  const ctx = {
    mode: "dev",
    viteConfig: { plugins, logger: { warn: (m: string) => warnings.push(m) } },
    rpc: {
      register(fn: FakeRegistration) {
        functions.set(fn.name, fn)
      },
      sharedState: {
        async get(key: string, options?: { initialValue?: object }) {
          let entry = states.get(key)
          if (!entry)
            states.set(
              key,
              (entry = { value: structuredClone(options?.initialValue), mutations: 0 }),
            )
          const state = entry
          return {
            value: () => state.value,
            mutate(fn: (draft: any) => void) {
              fn(state.value)
              state.mutations++
            },
          }
        },
      },
    },
    async install(definition: DevframeDefinition, options: unknown) {
      installs.push({ definition, options })
      install?.(definition)
      await definition.setup(ctx as any)
    },
  }
  return { ctx, warnings, functions, states, installs }
}

const corePlugin = (getDataStore: () => DataStore, apiVersion = 1): Partial<Plugin> => ({
  name: "little-gatsby",
  api: { apiVersion, getDataStore },
})

async function setup(plugin: Plugin, ctx: unknown) {
  await plugin.devtools!.setup(ctx as any)
}
const hook = (plugin: Plugin, name: "buildEnd" | "closeBundle") =>
  (plugin[name] as () => void).call({})

describe("datastoreInspector (the Vite plugin)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("is a serve-only DevTools plugin, skipped in builds", () => {
    const plugin = datastoreInspector()
    expect(plugin).toMatchObject({
      name: "little-gatsby-devtools:datastore",
      apply: "serve",
      devtools: { capabilities: { build: false } },
    })
  })

  it("warns once without little-gatsby's Vite plugin api, and does not throw", async () => {
    const plugin = datastoreInspector()
    for (const plugins of [
      [],
      [{ name: "little-gatsby" }],
      [corePlugin(() => ({}) as DataStore, 0)],
    ]) {
      const { ctx, warnings, installs } = fakeContext(plugins)
      await expect(setup(plugin, ctx)).resolves.toBeUndefined()
      expect(installs).toHaveLength(0)
      if (plugins.length === 0) {
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toMatch(/little-gatsby-devtools.*api version 1/)
      } else expect(warnings).toHaveLength(0)
    }
  })

  it("warns when the install throws, and does not throw", async () => {
    const plugin = datastoreInspector()
    const { ctx, warnings } = fakeContext([corePlugin(() => ({}) as DataStore)], () => {
      throw new Error("no hub")
    })
    await expect(setup(plugin, ctx)).resolves.toBeUndefined()
    expect(warnings).toEqual([
      "[little-gatsby-devtools] the Datastore panel could not be set up: no hub",
    ])
  })

  it("installs the dock and registers the RPC functions", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    ds.setNode(node("a", "T"))
    const getDataStore = vi.fn(() => ds as object as DataStore)
    const plugin = datastoreInspector()
    const { ctx, warnings, functions, installs, states } = fakeContext([corePlugin(getDataStore)])
    await setup(plugin, ctx)
    expect(warnings).toEqual([])
    expect(installs).toHaveLength(1)
    const { definition, options } = installs[0]!
    expect(options).toEqual({ dock: { category: "data" } })
    expect(definition).toMatchObject({
      id: ID,
      name: "Datastore",
      packageName: "little-gatsby-devtools",
      capabilities: { build: false },
    })
    expect(definition.icon).toMatch(/^data:image\/svg\+xml,/)
    expect(path.isAbsolute(definition.clientAssets as string)).toBe(true)
    expect(definition.clientAssets).toBe(path.resolve(import.meta.dirname, "../dist/client"))
    expect([...functions.keys()].sort()).toEqual(Object.values(RPC).sort())
    for (const fn of functions.values())
      expect(fn).toMatchObject({ type: "query", jsonSerializable: true })
    // every call gets the store anew
    const calls = getDataStore.mock.calls.length
    expect(functions.get(RPC.summary)!.handler()).toMatchObject({
      nodes: 1,
      store: "logfile",
      source: { mode: "live" },
    })
    expect(functions.get(RPC.nodes)!.handler({})).toMatchObject({ total: 1 })
    expect(functions.get(RPC.node)!.handler({ id: "a" })).toMatchObject({ id: "a", type: "T" })
    expect(getDataStore.mock.calls.length).toBe(calls + 3)
    expect(states.get(STATE_KEY)!.value).toMatchObject({
      stamp: { version: ds.inspect().version, nodes: 1, dataId: null },
    })
    hook(plugin, "closeBundle")
    ds.close()
  })

  it("updates the shared state when the store changed, until it is disposed", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    const plugin = datastoreInspector()
    const { ctx, states } = fakeContext([corePlugin(() => ds as object as DataStore)])
    vi.setSystemTime(1000)
    await setup(plugin, ctx)
    const state = states.get(STATE_KEY)!
    const mutations = state.mutations
    vi.advanceTimersByTime(3000)
    expect(state.mutations).toBe(mutations) // nothing changed
    vi.setSystemTime(5000)
    ds.setNode(node("a", "T"))
    vi.advanceTimersByTime(1000)
    expect(state.mutations).toBe(mutations + 1)
    expect(state.value as LiveState).toMatchObject({
      stamp: { version: ds.inspect().version, nodes: 1 },
    })
    expect((state.value as LiveState).changedAt).toBeGreaterThanOrEqual(5000)
    vi.advanceTimersByTime(5000)
    expect(state.mutations).toBe(mutations + 1)
    // the server closes: no more polling
    hook(plugin, "buildEnd")
    ds.setNode(node("b", "T"))
    vi.advanceTimersByTime(5000)
    expect(state.mutations).toBe(mutations + 1)
    expect(vi.getTimerCount()).toBe(0)
    ds.close()
  })

  it("stops the poller of an earlier setup when setup runs again", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    const plugin = datastoreInspector()
    await setup(plugin, fakeContext([corePlugin(() => ds as object as DataStore)]).ctx)
    expect(vi.getTimerCount()).toBe(1)
    await setup(plugin, fakeContext([corePlugin(() => ds as object as DataStore)]).ctx)
    expect(vi.getTimerCount()).toBe(1)
    hook(plugin, "closeBundle")
    expect(vi.getTimerCount()).toBe(0)
    ds.close()
  })

  it("passes the store's source to the summary, and does not poll with pollInterval 0", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    ds.setNode(node("a", "T"))
    const source: SourceInfo = {
      mode: "offline",
      input: "/site/.cache",
      archive: "/site/cache.tgz",
      location: "/tmp/lg-devtools-x/data/logfile",
      readonly: true,
      writerVersion: "1.2.3",
      buildPersisted: true,
      unpersistedBytes: 0,
      notes: [],
      openedAt: 1,
    }
    const frame = createDatastoreDevframe(() => ds as object as DataStore, {
      pollInterval: 0,
      source: () => source,
    })
    const { ctx, functions, states } = fakeContext([])
    await frame.setup(ctx as any)
    expect(functions.get(RPC.summary)!.handler()).toMatchObject({ nodes: 1, source })
    expect(states.get(STATE_KEY)!.value.stamp).toMatchObject({ nodes: 1 })
    expect(vi.getTimerCount()).toBe(0)
    frame.dispose()
    ds.close()
  })

  it("polls other stores by node count and highest counter, and follows a replaced store", async () => {
    let count = 1
    const generic = {
      name: "memory",
      countNodes: () => count,
      getMaxNodeCounter: () => count,
      getTypes: () => [],
    } as unknown as DataStore
    let store = generic
    const frame = createDatastoreDevframe(() => store, { pollInterval: 500 })
    const { ctx, states } = fakeContext([])
    await frame.setup(ctx as any)
    const state = states.get(STATE_KEY)!
    const mutations = state.mutations
    expect(state.value.stamp).toEqual({ version: null, nodes: 1, dataId: null })
    count = 2
    vi.advanceTimersByTime(500)
    expect(state.mutations).toBe(mutations + 1)
    expect(state.value.stamp.nodes).toBe(2)
    // bootstrap replaces the store (same counts)
    store = { ...generic } as DataStore
    vi.advanceTimersByTime(500)
    expect(state.mutations).toBe(mutations + 2)
    // a store that throws: the poller keeps going
    store = {
      countNodes: () => {
        throw new Error("x")
      },
    } as unknown as DataStore
    vi.advanceTimersByTime(500)
    expect(state.mutations).toBe(mutations + 2)
    frame.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
})
