import type { ViteDevToolsNodeContext } from "@vitejs/devtools-kit"
import type { DataStore, GoatlyVitePluginApi } from "goatly/node"
import type { Plugin } from "vite"
import { createDatastoreDevframe, type DatastoreDevframe } from "./devframe"

const PREFIX = "[goatly-devtools]"

/**
 * A Vite DevTools dock ("Datastore") that inspects goatly's live node datastore during
 * `goatly develop`. Needs `DevTools()` of `@vitejs/devtools` in the same Vite config.
 */
export function datastoreInspector(): Plugin {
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
    name: "goatly-devtools:datastore",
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
              "the Datastore panel needs goatly's Vite plugin with `api.getDataStore` " +
                "(goatly with Vite plugin api version 1 or later), in `goatly develop`",
            )
            return
          }
          const frame = createDatastoreDevframe(getStore)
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
    closeBundle: dispose,
  }
}

/** `getDataStore` of the goatly Vite plugin of this server (undefined: none, or too old) */
function coreApi(ctx: ViteDevToolsNodeContext): (() => DataStore) | undefined {
  const api: unknown = ctx.viteConfig.plugins.find((p) => p.name === "goatly")?.api
  if (typeof api !== "object" || api === null) return undefined
  const { apiVersion, getDataStore } = api as Partial<GoatlyVitePluginApi>
  if (typeof apiVersion !== "number" || apiVersion < 1 || typeof getDataStore !== "function")
    return undefined
  return () => getDataStore.call(api)
}
