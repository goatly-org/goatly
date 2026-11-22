import { fileURLToPath } from "node:url"
import type { DevframeDefinition, DevframeNodeContext } from "devframe"
import type { DataStore } from "little-gatsby/node"
import pkg from "../package.json" with { type: "json" }
import { createHandlers, stampOf, type InspectableStore } from "./handlers"
import { ID, RPC, STATE_KEY, type LiveState, type SourceInfo, type Stamp } from "./protocol"

export interface DatastoreDevframeOptions {
  /** milliseconds between checks for changes of the store (default: 1000; 0: no polling) */
  pollInterval?: number
  /** where the store comes from, for `Summary.source` (default: live) */
  source?: () => SourceInfo
}

/** the devframe and the disposal of its poller */
export interface DatastoreDevframe extends DevframeDefinition {
  /** stops the poller (setup runs again after it) */
  dispose(): void
}

const HOMEPAGE = "https://github.com/Pyrax/little-gatsby/tree/main/packages/little-gatsby-devtools"

// a database (offline-safe: no Iconify lookup)
const ICON = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#8b8b8b" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>',
)}`

/**
 * The "Datastore" devframe: the RPC functions of protocol.ts over the live datastore
 * (`getStore()` is called by every handler: bootstrap replaces the store) and a poller that updates
 * the shared state when the store changed.
 */
export function createDatastoreDevframe(
  getStore: () => DataStore,
  options: DatastoreDevframeOptions = {},
): DatastoreDevframe {
  const pollInterval = options.pollInterval ?? 1000
  let timer: ReturnType<typeof setInterval> | undefined
  let disposed = false
  const dispose = () => {
    disposed = true
    if (timer) clearInterval(timer)
    timer = undefined
  }

  return {
    id: ID,
    name: "Datastore",
    version: pkg.version,
    packageName: pkg.name,
    homepage: HOMEPAGE,
    description: pkg.description,
    importMetaUrl: import.meta.url,
    icon: ICON,
    // (absolute: the hub resolves a relative path against the cwd; `../dist/client` from src/ and
    // from dist/)
    clientAssets: fileURLToPath(new URL("../dist/client", import.meta.url)),
    capabilities: { build: false },
    dispose,
    async setup(ctx: DevframeNodeContext) {
      dispose()
      disposed = false
      const handlers = createHandlers(getStore, { source: options.source })
      const functions = [
        [RPC.summary, handlers.summary],
        [RPC.nodes, handlers.nodes],
        [RPC.node, handlers.node],
        [RPC.value, handlers.value],
        [RPC.nodeJson, handlers.nodeJson],
      ] as const
      for (const [name, handler] of functions)
        ctx.rpc.register({ name, type: "query", jsonSerializable: true, handler }, true)

      let last = fingerprint(getStore())
      const state = await ctx.rpc.sharedState.get<LiveState>(STATE_KEY, {
        initialValue: { stamp: last.stamp, changedAt: Date.now() },
      })
      state.mutate((draft) => {
        draft.stamp = last.stamp
      })
      if (disposed || !pollInterval) return
      timer = setInterval(() => {
        let next: Fingerprint
        try {
          next = fingerprint(getStore())
        } catch {
          // (e.g. a custom store that throws: try again next time)
          return
        }
        if (next.store === last.store && next.key === last.key) return
        last = next
        state.mutate((draft) => {
          draft.stamp = next.stamp
          draft.changedAt = Date.now()
        })
      }, pollInterval)
      timer.unref?.()
    },
  }
}

interface Fingerprint {
  store: DataStore
  key: string
  stamp: Stamp
}

/**
 * Identifies the store's state in O(1): the logfile store's change counter (and data file),
 * otherwise the node count and the highest node counter
 */
export function fingerprint(store: InspectableStore): Fingerprint {
  const inspection = store.inspect?.()
  const stamp = stampOf(store, inspection)
  const key = inspection
    ? `${inspection.version}:${inspection.dataId}`
    : `${stamp.nodes}:${store.getMaxNodeCounter?.() ?? ""}`
  return { store, key, stamp }
}
