import type { Plugin } from "vite"

export interface DatastoreInspectorOptions {
  /** milliseconds between checks for changes of the store (default: 1000; 0: no live updates) */
  pollInterval?: number
}

/**
 * A Vite DevTools dock ("Datastore") that inspects little-gatsby's live node datastore during
 * `little-gatsby develop`: the store's counters (for the logfile store: bytes written, garbage,
 * pending writes, cache), the node types, a paged and searchable node list and each node's record,
 * parent, children and value. Read-only: it never writes to the store or opens its files.
 *
 * Needs `DevTools()` of `@vitejs/devtools` in the same Vite config. Add both in develop only, e.g.
 * in gatsby-config:
 *
 * ```ts
 * import type { GatsbyConfig } from "gatsby"
 *
 * const config: GatsbyConfig = {
 *   vite: async ({ stage }) =>
 *     stage === "develop"
 *       ? {
 *           plugins: [
 *             (await import("@vitejs/devtools")).DevTools({
 *               builtinDevTools: { integrations: false, terminals: false },
 *             }),
 *             (await import("little-gatsby-devtools")).datastoreInspector(),
 *           ],
 *         }
 *       : {},
 * }
 *
 * export default config
 * ```
 */
export declare function datastoreInspector(options?: DatastoreInspectorOptions): Plugin
