import { MagicString } from "magic-string"
import type { Plugin, PluginOption } from "vite"
import type { PreactOptions } from "./options"
import { parseSync } from "./parser"
import { findManifest, PREACT_SPECIFIERS } from "./specifiers"

const REACT_IMPORT_HINT = /\b(?:react|react-dom|scheduler)\b/
/** the id of @vitejs/plugin-react's Fast Refresh runtime (its preamble and wrapper import it) */
const REFRESH_RUNTIME_ID = "/@react-refresh"
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const slash = (p: string) => p.replace(/\\/g, "/")
/** A URL Vite serves a file by: `/@fs/` and the absolute path. */
const fsUrl = (file: string) => `/@fs/${slash(file).replace(/^\//, "")}`

/**
 * Rewrites `import … from "react"` (and react-dom, scheduler) to the preact/compat specifiers. Used
 * for develop's server rendering: Vite decides what to externalize by the import specifier as
 * written, so the module runner then loads Preact through Node – the same instance as the
 * dependencies Vite externalizes, whose `react` imports go through the renderer's Node hooks.
 */
export function rewriteReactImports(code: string, id: string): { code: string; map: any } | null {
  if (!REACT_IMPORT_HINT.test(code)) return null
  let module: any
  try {
    module = parseSync(id.split("?")[0]!, code, { lang: "js", sourceType: "module" }).module
  } catch {
    return null
  }
  const s = new MagicString(code)
  const rewrite = (span: { start: number; end: number } | null | undefined) => {
    if (!span) return
    const literal = code.slice(span.start, span.end)
    const quote = literal[0]
    if ((quote !== '"' && quote !== "'" && quote !== "`") || literal.at(-1) !== quote) return
    const specifier = literal.slice(1, -1)
    if (!Object.hasOwn(PREACT_SPECIFIERS, specifier)) return
    s.overwrite(span.start, span.end, JSON.stringify(PREACT_SPECIFIERS[specifier]))
  }
  for (const i of module.staticImports) rewrite(i.moduleRequest)
  for (const e of module.staticExports) for (const entry of e.entries) rewrite(entry.moduleRequest)
  for (const d of module.dynamicImports) rewrite(d.moduleRequest)
  if (!s.hasChanged()) return null
  return { code: s.toString(), map: s.generateMap({ source: id, hires: "boundary" }) }
}

/** Whether package `name` is installed in the site (for the nested `optimizeDeps.include` syntax). */
function installed(root: string, name: string): boolean {
  try {
    findManifest(name, root)
    return true
  } catch {
    return false
  }
}

/**
 * Vite plugins that replace React with Preact.
 * - every environment: React specifiers are aliased to preact/compat's (bare, so that Vite's
 *   dependency pre-bundling, which applies aliases too, and the site's modules share one Preact)
 * - develop, browser: Preact is pre-bundled up front, @vitejs/plugin-react's Fast Refresh runtime is
 *   replaced with Prefresh's (see runtime/refresh.ts), `preact/debug` or `preact/devtools`
 * - develop, server: React imports are rewritten to preact/compat's specifiers, which Vite
 *   externalizes (resolved from the site root, `resolve.dedupe`), so the module runner and the
 *   dependencies Node loads share one Preact instance
 */
export function preactVitePlugins(options: {
  isBuild: boolean
  root: string
  config?: PreactOptions
  /** absolute paths of the runtime modules */
  runtime: { client: string; refresh: string }
}): PluginOption[] {
  const { root, runtime } = options
  const debug = options.config?.debug === true
  const devtools = !debug && options.config?.devtools !== false
  const tools = debug ? "preact/debug" : devtools ? "preact/devtools" : undefined
  const ownDeps = installed(root, "@goatly/preact")
    ? ["@goatly/preact > @prefresh/core", "@goatly/preact > @prefresh/utils"]
    : []
  const isServer = (environment: { config: { consumer: string } }) =>
    environment.config.consumer === "server"

  const config: Plugin = {
    name: "goatly:preact",
    enforce: "pre",
    config: () => ({
      resolve: {
        alias: Object.entries(PREACT_SPECIFIERS).map(([find, replacement]) => ({
          find: new RegExp(`^${escapeRe(find)}$`),
          replacement,
        })),
      },
      optimizeDeps: options.isBuild
        ? undefined
        : {
            // up front: discovered on the first page load, they would make Vite optimize again
            // and reload the page
            include: [
              "preact",
              "preact/hooks",
              "preact/compat",
              "preact/compat/client",
              "preact/compat/jsx-runtime",
              "preact/compat/jsx-dev-runtime",
              "preact/jsx-runtime",
              "preact/jsx-dev-runtime",
              ...(tools ? [tools] : []),
              ...ownDeps,
            ],
          },
    }),
  }

  const plugins: PluginOption[] = [config]
  if (!options.isBuild) {
    const clientId = slash(runtime.client)
    plugins.push(
      {
        // @vitejs/plugin-react (which goatly always adds) instruments components for React Fast
        // Refresh and imports its runtime as /@react-refresh, which does nothing with Preact: this
        // serves Prefresh's in its place, with the same API (see runtime/refresh.ts)
        name: "goatly:preact-refresh",
        apply: "serve",
        applyToEnvironment: (environment) => !isServer(environment),
        resolveId: {
          order: "pre",
          filter: { id: new RegExp(`^${escapeRe(REFRESH_RUNTIME_ID)}$`) },
          handler: (id) => (id === REFRESH_RUNTIME_ID ? id : null),
        },
        load: {
          order: "pre",
          filter: { id: new RegExp(`^${escapeRe(REFRESH_RUNTIME_ID)}$`) },
          handler(id) {
            if (id !== REFRESH_RUNTIME_ID) return null
            const url = JSON.stringify(fsUrl(runtime.refresh))
            return `export * from ${url}\nexport { default } from ${url}\n`
          },
        },
      } satisfies Plugin,
      {
        name: "goatly:preact-ssr-imports",
        enforce: "post",
        applyToEnvironment: isServer,
        transform: {
          // by content: modules of other plugins (.mdx, svg?react, …) import the JSX runtime too
          filter: { code: REACT_IMPORT_HINT },
          handler: (code, id) => (id.startsWith("\0") ? null : rewriteReactImports(code, id)),
        },
      } satisfies Plugin,
    )
    if (tools)
      plugins.push({
        // before the page renders: preact/debug and preact/devtools hook into Preact's options
        name: "goatly:preact-devtools",
        apply: "serve",
        applyToEnvironment: (environment) => !isServer(environment),
        transform: {
          filter: { id: new RegExp(`^${escapeRe(clientId)}$`) },
          handler: (code, id) =>
            slash(id.split("?")[0]!) === clientId
              ? { code: `import ${JSON.stringify(tools)};\n${code}`, map: null }
              : null,
        },
      } satisfies Plugin)
  }
  return plugins
}
