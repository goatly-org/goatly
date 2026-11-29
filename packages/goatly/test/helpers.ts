import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resetStore, store } from "../src/node/redux"
import { setDataStore, LogFileDataStore } from "../src/node/datastore"
import { resetActionCaches, getActionsForApi, clearBoundActionCache } from "../src/node/actions"
import { clearQueryEngineCaches } from "../src/node/schema/query-engine"
import { reporter } from "../src/node/reporter"
import type { FlattenedPlugin } from "../src/node/types"
import { resetInlineRootsNeeded } from "../src/node/schema/inline-objects"

/** each freshState() gets an empty logfile store of its own, in a directory removed on exit */
let storeRoot: string | undefined
let storeCount = 0
let lastStore: LogFileDataStore | undefined
function freshDataStore() {
  if (!storeRoot) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-test-store-"))
    storeRoot = root
    process.once("exit", () => fs.rmSync(root, { recursive: true, force: true }))
  }
  lastStore?.clear()
  lastStore = new LogFileDataStore({ dir: path.join(storeRoot, String(storeCount++)) })
  return lastStore
}

export function freshState(plugins: Partial<FlattenedPlugin>[] = []) {
  resetStore()
  setDataStore(freshDataStore())
  resetActionCaches()
  clearBoundActionCache()
  clearQueryEngineCaches()
  resetInlineRootsNeeded()
  reporter.throwOnPanic = true
  reporter.silent = true
  store.dispatch({
    type: "SET_SITE_FLATTENED_PLUGINS",
    payload: plugins.map((p, i) => ({
      id: `p${i}`,
      name: p.name ?? `plugin-${i}`,
      version: "1.0.0",
      resolve: "/",
      pluginOptions: { plugins: [] },
      nodeAPIs: Object.keys(p.module ?? {}),
      browserAPIs: [],
      ssrAPIs: [],
      pluginFilepath: "/",
      ...p,
    })),
  })
}

export function actionsFor(pluginName = "test-plugin", api = "sourceNodes") {
  return getActionsForApi(api, { name: pluginName })
}
