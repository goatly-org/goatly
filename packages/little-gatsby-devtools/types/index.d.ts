import type { Plugin } from "vite"

/**
 * A Vite DevTools dock ("Datastore") that inspects little-gatsby's live node datastore during
 * `little-gatsby develop`: the store's counters (for the logfile store: bytes written, garbage,
 * pending writes, cache), the node types, a paged and searchable node list and each node's record,
 * parent, children and value. Read-only: it never writes to the store or opens its files.
 *
 * Needs `DevTools()` of `@vitejs/devtools` in the same Vite config, in develop only: see the README.
 */
export declare function datastoreInspector(): Plugin
