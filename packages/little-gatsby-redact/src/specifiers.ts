import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { registerRedactEntry, type Warn } from "./redact-patches"

/**
 * React specifiers and the `@tanstack/redact` entry points that replace them. The same table as
 * Redact's own Vite plugin (`@tanstack/redact/vite`), which little-gatsby uses for the browser
 * bundle. The server side (SSR bundle, dev SSR and Node) is mapped by little-gatsby-redact, see
 * `redactVitePlugins` (vite.ts) and the renderer's Node hooks (renderer.ts).
 */
export const REDACT_SPECIFIERS: Readonly<Record<string, string>> = {
  react: "@tanstack/redact",
  "react/jsx-runtime": "@tanstack/redact/jsx-runtime",
  "react/jsx-dev-runtime": "@tanstack/redact/jsx-dev-runtime",
  "react/compiler-runtime": "@tanstack/redact/compiler-runtime",
  "react-dom": "@tanstack/redact/dom",
  "react-dom/client": "@tanstack/redact/dom-client",
  "react-dom/profiling": "@tanstack/redact/dom-profiling",
  "react-dom/test-utils": "@tanstack/redact/dom-test-utils",
  "react-dom/server": "@tanstack/redact/server",
  "react-dom/server.browser": "@tanstack/redact/server",
  "react-dom/server.bun": "@tanstack/redact/server",
  "react-dom/server.edge": "@tanstack/redact/server",
  "react-dom/server.node": "@tanstack/redact/server",
  "react-dom/static.edge": "@tanstack/redact/server",
  scheduler: "@tanstack/redact/scheduler",
  // React has useSyncExternalStore built in; Redact also exports the selector variant
  "use-sync-external-store": "@tanstack/redact",
  "use-sync-external-store/index.js": "@tanstack/redact",
  "use-sync-external-store/shim": "@tanstack/redact",
  "use-sync-external-store/shim/index.js": "@tanstack/redact",
  "use-sync-external-store/with-selector": "@tanstack/redact",
  "use-sync-external-store/with-selector.js": "@tanstack/redact",
  "use-sync-external-store/shim/with-selector": "@tanstack/redact",
  "use-sync-external-store/shim/with-selector.js": "@tanstack/redact",
}

/** Redact's own entry points (direct imports resolve to the same files: one instance). */
export const REDACT_ENTRIES = [...new Set(Object.values(REDACT_SPECIFIERS))]

export const REDACT_INSTALL_HINT =
  "The renderer little-gatsby-redact renders with TanStack Redact: install it in the site (npm install @tanstack/redact@0.3.1)"

const packageRequire = createRequire(import.meta.url)
const resolvedByRoot = new Map<string, Map<string, string>>()

/**
 * Absolute (real) paths of Redact's entry points, for every React specifier and Redact entry point.
 * Resolved from the site first – like Redact's browser plugin (`resolveFrom`) and like Vite resolves
 * the externalized dev SSR imports (`resolve.dedupe`) – then from this package (its peer
 * dependency).
 */
export function redactFiles(root: string, warn: Warn = console.warn): Map<string, string> {
  const cached = resolvedByRoot.get(root)
  if (cached) return cached
  const requires = [createRequire(path.join(root, "package.json")), packageRequire]
  const byEntry = new Map<string, string>()
  for (const entry of REDACT_ENTRIES) {
    let file: string | undefined
    for (const req of requires) {
      try {
        file = fs.realpathSync(req.resolve(entry))
        break
      } catch {}
    }
    if (!file) throw new Error(`${REDACT_INSTALL_HINT}\n(${entry} could not be resolved)`)
    // (a linked checkout is not in a @tanstack/redact directory: its files are known from here)
    registerRedactEntry(file, warn)
    byEntry.set(entry, file)
  }
  const files = new Map<string, string>()
  for (const [specifier, entry] of Object.entries(REDACT_SPECIFIERS))
    files.set(specifier, byEntry.get(entry)!)
  for (const [entry, file] of byEntry) files.set(entry, file)
  resolvedByRoot.set(root, files)
  return files
}
