/**
 * What the modules Astro bundles into the site (`@goatly/astro/data`, the content loader, the Vite
 * plugin's static query modules) reach goatly through. The integration runs in the process that
 * renders the pages (the dev server, or the build with Astro's default prerenderer), and registers
 * it on `globalThis`: those modules are bundled by Astro, or evaluated by Vite's module runner, so
 * they share no module instance with the integration – only the process.
 */
import type { HostQueryResult } from "goatly/node"

const KEY = Symbol.for("@goatly/astro/bridge")

export interface Bridge {
  /** increases when a member changes incompatibly */
  version: 1
  /** resolves once goatly's data layer can be queried: its bootstrap ran (dev) or its build (build) */
  ready(): Promise<void>
  /** runs a query against the site's GraphQL schema */
  query<TData = Record<string, any>>(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<HostQueryResult<TData>>
  /**
   * dev: calls `listener` after goatly's data, pages or queries changed. The pages in the browser
   * are loaded again once the listeners (and the promises they return) are done.
   */
  onDataUpdate(listener: () => void | Promise<void>): () => void
}

export function registerBridge(bridge: Bridge | undefined) {
  ;(globalThis as any)[KEY] = bridge
}

export function getBridge(): Bridge | undefined {
  return (globalThis as any)[KEY]
}

/** the bridge, or an error that says why there is none */
export function requireBridge(what: string): Bridge {
  const bridge = getBridge()
  if (!bridge)
    throw new Error(
      `${what} needs the goatly() integration of @goatly/astro in astro.config, and runs where ` +
        "Astro renders the site: in `astro dev` and in `astro build` with its default " +
        "prerenderer (not in the browser, in prerender workers, or in a deployed server).",
    )
  return bridge
}
