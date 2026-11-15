import { resetStore, store } from "../src/node/redux"
import { setDataStore, MemoryDataStore } from "../src/node/datastore"
import { resetActionCaches, getActionsForApi, clearBoundActionCache } from "../src/node/actions"
import {
  clearQueryEngineCaches,
  reattachQueryEngineListeners,
} from "../src/node/schema/query-engine"
import { reporter } from "../src/node/reporter"
import type { FlattenedPlugin } from "../src/node/types"

export function freshState(plugins: Partial<FlattenedPlugin>[] = []) {
  resetStore()
  reattachQueryEngineListeners()
  setDataStore(new MemoryDataStore())
  resetActionCaches()
  clearBoundActionCache()
  clearQueryEngineCaches()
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
