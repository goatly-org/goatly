import type { ViteDevToolsNodeContext } from "@vitejs/devtools-kit"
import type { DataStore, LittleGatsbyVitePluginApi } from "little-gatsby/node"
import type { Plugin } from "vite"
import { createDatastoreDevframe, type DatastoreDevframe } from "./devframe"

export interface DatastoreInspectorOptions {
  /** milliseconds between checks for changes of the store (default: 1000; 0: no live updates) */
  pollInterval?: number
}

const PREFIX = "[little-gatsby-devtools]"

/**
 * A Vite DevTools dock ("Datastore") that inspects little-gatsby's live node datastore during
 * `little-gatsby develop`. Needs `DevTools()` of `@vitejs/devtools` in the same Vite config.
 */
export function datastoreInspector(options: DatastoreInspectorOptions = {}): Plugin {
  let current: DatastoreDevframe | undefined
  let warned = false
  const dispose = () => {
    current?.dispose()
    current = undefined
  }
  const warnOnce = (ctx: ViteDevToolsNodeContext, message: string) => {
    if (warned) return
    warned = true
    ctx.viteConfig.logger.warn(`${PREFIX} ${message}`)
  }

  return {
    name: "little-gatsby-devtools:datastore",
    apply: "serve",
    devtools: {
      capabilities: { build: false },
      // (never throws: a throwing setup disables all of Vite DevTools)
      async setup(ctx) {
        dispose()
        try {
          const getStore = coreApi(ctx)
          if (!getStore) {
            warnOnce(
              ctx,
              "the Datastore panel needs little-gatsby's Vite plugin with `api.getDataStore` " +
                "(little-gatsby with Vite plugin api version 1 or later), in `little-gatsby develop`",
            )
            return
          }
          const frame = createDatastoreDevframe(getStore, { pollInterval: options.pollInterval })
          current = frame
          await ctx.install(frame, { dock: { category: "data" } })
        } catch (e) {
          dispose()
          ctx.viteConfig.logger.warn(
            `${PREFIX} the Datastore panel could not be set up: ${e instanceof Error ? e.message : String(e)}`,
          )
        }
      },
    },
    // (the server closes)
    buildEnd() {
      dispose()
    },
    closeBundle() {
      dispose()
    },
  }
}

/** `getDataStore` of the little-gatsby Vite plugin of this server (undefined: none, or too old) */
function coreApi(ctx: ViteDevToolsNodeContext): (() => DataStore) | undefined {
  const api: unknown = ctx.viteConfig.plugins.find((p) => p.name === "little-gatsby")?.api
  if (typeof api !== "object" || api === null) return undefined
  const { apiVersion, getDataStore } = api as Partial<LittleGatsbyVitePluginApi>
  if (typeof apiVersion !== "number" || apiVersion < 1 || typeof getDataStore !== "function")
    return undefined
  return () => getDataStore.call(api)
}
