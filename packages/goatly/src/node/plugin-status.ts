import { isMainThread } from "node:worker_threads"
import { getCache } from "./cache"
import { store } from "./redux"
import { reporter } from "./reporter"

/**
 * `setPluginStatus` between runs. Gatsby keeps its redux `status` (plugins' status objects) in
 * its state cache and restores it on the next run, so a source plugin that stores its sync state
 * there continues where it left off. gatsby-source-contentful does: its sync token is
 * `store.getState().status.plugins["gatsby-source-contentful"]["contentful-sync-token-<space>"]`.
 * Without it every build makes an initial sync, and an entry deleted in Contentful is never
 * reported as deleted (only a sync with a token reports deletions), so its node, restored from the
 * cache with the others, would stay on the site for good.
 *
 * The status lives in a plugin cache of its own, written whenever it changes: plugin cache writes
 * become permanent with the nodes of the run (see persistState), are reverted when a run stops
 * before that, and are deleted with the other plugin caches when the cache is invalidated. So the
 * restored status always belongs to the restored nodes.
 */
const CACHE_NAME = "goatly-plugin-status"
const KEY = "plugins"

/** the status of the last run was restored: until then, saving it would overwrite it */
let restored = false
/** a status was set before the restore (onPreInit): saved once it is merged */
let setEarly = false
let warned = false

function write() {
  getCache(CACHE_NAME)
    .set(KEY, store.getState().status.plugins)
    .catch((e: Error) => {
      if (warned) return
      warned = true
      reporter.warn(
        `The status a plugin set with setPluginStatus could not be kept for the next run: ${e.message}`,
      )
    })
}

/** a new run (bootstrap): its status is not restored yet */
export function startPluginStatusRun() {
  restored = false
  setEarly = false
}

/**
 * Writes the current status (after a SET_PLUGIN_STATUS). Only in the main thread: query workers
 * start with an empty status, which would replace the main thread's.
 */
export function savePluginStatus() {
  if (!isMainThread) return
  if (restored) write()
  else setEarly = true
}

/**
 * The status of the last run, once the cache is initialized (it is gone when the caches were
 * deleted). What plugins set before (in onPreInit) is merged over it.
 *
 * `nodesRestored`: false when the nodes of the last run did not come back, e.g. with a datastore
 * without load(), which starts empty but keeps the plugin caches. Like Gatsby, whose status is
 * restored with its nodes, the status is not restored then: a sync token would make a source
 * plugin fetch only what changed, and the site would miss everything else.
 */
export async function restorePluginStatus({ nodesRestored = true } = {}) {
  const saved = nodesRestored ? await getCache(CACHE_NAME).get(KEY) : undefined
  const state = store.getState().status
  if (saved && typeof saved === "object") {
    // (copies: the cache's decoded value is shared with its other readers, the reducer changes
    // the store's objects in place)
    const merged: Record<string, Record<string, unknown>> = {}
    for (const [name, status] of Object.entries(saved as Record<string, Record<string, unknown>>))
      merged[name] = { ...status }
    for (const [name, status] of Object.entries(state.plugins))
      merged[name] = { ...merged[name], ...status }
    state.plugins = merged
  }
  restored = true
  if (setEarly) write()
  setEarly = false
}
