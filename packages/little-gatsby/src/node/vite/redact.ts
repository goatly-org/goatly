import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import MagicString from "magic-string"
import { parseSync } from "oxc-parser"
import type { Plugin, PluginOption } from "vite"
import type { RedactFeatures, RedactPreset } from "@tanstack/redact/vite"
import { patchRedactFile, REDACT_FILE_FILTER } from "../redact-patches"

/**
 * React specifiers and the `@tanstack/redact` entry points that replace them. The same table as
 * Redact's own Vite plugin (`@tanstack/redact/vite`), which little-gatsby uses for the browser
 * bundle. The server side (SSR bundle, dev SSR and Node) is mapped by little-gatsby, see
 * `redactVitePlugins` and `mapReactSpecifier`.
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
const REDACT_ENTRIES = [...new Set(Object.values(REDACT_SPECIFIERS))]

/** Features of Redact's Vite plugin (`redact.features` in gatsby-config). */
export const REDACT_FEATURES = [
  "activity",
  "fragmentRefs",
  "viewTransitions",
  "portal",
  "context",
  "suspense",
  "memo",
  "forwardRef",
  "lazy",
  "classComponents",
  "hydration",
] as const

/** Problems of a `redact` option in gatsby-config (empty when it is valid). */
export function validateRedactConfig(value: unknown): string[] {
  if (value === undefined) return []
  if (!value || typeof value !== "object" || Array.isArray(value))
    return ['"redact" must be an object: { preset?: "full" | "nano", features?: { … } }']
  const problems: string[] = []
  const { preset, features, ...rest } = value as Record<string, unknown>
  for (const key of Object.keys(rest)) problems.push(`unknown key "redact.${key}"`)
  if (preset !== undefined && preset !== "full" && preset !== "nano")
    problems.push(`"redact.preset" must be "full" or "nano", not ${JSON.stringify(preset)}`)
  if (features !== undefined) {
    if (!features || typeof features !== "object" || Array.isArray(features))
      problems.push('"redact.features" must be an object of booleans')
    else
      for (const [key, enabled] of Object.entries(features)) {
        if (!(REDACT_FEATURES as readonly string[]).includes(key))
          problems.push(
            `unknown feature "redact.features.${key}" (features: ${REDACT_FEATURES.join(", ")})`,
          )
        else if (typeof enabled !== "boolean")
          problems.push(`"redact.features.${key}" must be true or false`)
      }
  }
  return problems
}

/** Options of Redact's Vite plugin that sites can set (`redact` in gatsby-config). */
export interface RedactConfig {
  /** `"full"` (default): every stable React feature. `"nano"`: opt in to features. */
  preset?: RedactPreset
  /** Features to add to or remove from the preset (browser bundle only). */
  features?: RedactFeatures
}

/**
 * Features the little-gatsby runtime itself depends on, so they are always on: hydration of the
 * server-rendered pages, contexts (router, static queries, plugin wrappers) and portals (the
 * `Head` export is rendered into a detached element and synced into `document.head`).
 */
export const REQUIRED_REDACT_FEATURES = { hydration: true, context: true, portal: true } as const

export const REDACT_INSTALL_HINT =
  "little-gatsby renders with TanStack Redact instead of React. Install it in the site: npm install @tanstack/redact"

const packageRequire = createRequire(import.meta.url)
const resolvedByRoot = new Map<string, Map<string, string>>()

/**
 * Absolute (real) paths of Redact's entry points, for every React specifier and Redact entry point.
 * Resolved from the site first – like Redact's browser plugin (`resolveFrom`) and like Vite resolves
 * the externalized dev SSR imports (`resolve.dedupe`) – then from little-gatsby (its peer dependency).
 */
export function redactFiles(root: string = process.cwd()): Map<string, string> {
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
    byEntry.set(entry, file)
  }
  const files = new Map<string, string>()
  for (const [specifier, entry] of Object.entries(REDACT_SPECIFIERS))
    files.set(specifier, byEntry.get(entry)!)
  for (const [entry, file] of byEntry) files.set(entry, file)
  resolvedByRoot.set(root, files)
  return files
}

/**
 * Node module resolution (module hooks): `react`, `react-dom/server`, … → Redact. Covers
 * dependencies that Node loads itself, e.g. those Vite externalizes in dev SSR. Undefined for any
 * other specifier, and when Redact is not installed (the Vite config reports that).
 */
export function mapReactSpecifier(specifier: string): string | undefined {
  if (!Object.hasOwn(REDACT_SPECIFIERS, specifier)) return undefined
  try {
    return redactFiles().get(specifier)
  } catch {
    return undefined
  }
}

const REACT_IMPORT_HINT = /\b(?:react|react-dom|scheduler|use-sync-external-store)\b/

/**
 * Rewrites `import … from "react"` (and react-dom, scheduler, use-sync-external-store) to the
 * `@tanstack/redact` specifiers. Used for dev SSR: Vite decides what to externalize by the import
 * specifier as written, so the module runner then loads Redact through Node – the same instance as
 * the dependencies Vite externalizes (their `react` imports go through the module hooks).
 */
export function rewriteReactImports(code: string, id: string): { code: string; map: any } | null {
  if (!REACT_IMPORT_HINT.test(code)) return null
  let module: any
  try {
    module = parseSync(id.split("?")[0]!, code, { lang: "js", sourceType: "module" } as any).module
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
    if (!Object.hasOwn(REDACT_SPECIFIERS, specifier)) return
    s.overwrite(span.start, span.end, JSON.stringify(REDACT_SPECIFIERS[specifier]))
  }
  for (const i of module.staticImports) rewrite(i.moduleRequest)
  for (const e of module.staticExports) for (const entry of e.entries) rewrite(entry.moduleRequest)
  for (const d of module.dynamicImports) rewrite(d.moduleRequest)
  if (!s.hasChanged()) return null
  return { code: s.toString(), map: s.generateMap({ source: id, hires: "boundary" }) }
}

/**
 * Vite plugins that replace React with Redact.
 * - browser: Redact's own plugin (`@tanstack/redact/vite`: aliases, feature selection, keeps real
 *   React out of dependency pre-bundling)
 * - SSR bundle (build): React specifiers resolve to Redact's files, which are bundled
 * - dev SSR: React imports are rewritten to Redact's specifiers, which Vite externalizes (resolved
 *   from the site root, `resolve.dedupe`), so the module runner and the dependencies Node loads
 *   share one Redact instance
 */
export async function redactVitePlugins(options: {
  isBuild: boolean
  root: string
  config?: RedactConfig
}): Promise<PluginOption[]> {
  let redact: typeof import("@tanstack/redact/vite").redact
  try {
    ;({ redact } = await import("@tanstack/redact/vite"))
  } catch (e) {
    throw new Error(`${REDACT_INSTALL_HINT}\n(${String(e)})`, { cause: e })
  }
  const files = redactFiles(options.root)
  const { preset, features } = options.config ?? {}
  const browser = (
    redact({
      environments: ["client"],
      resolveFrom: options.root,
      preset,
      features: { ...features, ...REQUIRED_REDACT_FEATURES },
    }) as Plugin[]
  )
    // When the site also has react@18 installed, this part rewrites Redact's browser runtime to
    // React 18's element and context protocols, for elements created by real React. Here every
    // `react` import is Redact, and the server renders with Redact's own (React 19) protocols.
    .filter((plugin) => plugin.name !== "redact:react18")
  const isServer = (environment: { config: { consumer: string } }) =>
    environment.config.consumer === "server"
  const resolve: Plugin = {
    name: "little-gatsby:redact-ssr",
    enforce: "pre",
    applyToEnvironment: isServer,
    resolveId: (id) => files.get(id) ?? null,
  }
  // little-gatsby's fixes of Redact (see ../redact-patches.ts), in every environment
  const patches: Plugin = {
    name: "little-gatsby:redact-patches",
    enforce: "pre",
    transform: {
      filter: { id: REDACT_FILE_FILTER },
      handler(code, id) {
        const patched = patchRedactFile(id, code)
        return patched === undefined ? null : { code: patched, map: null }
      },
    },
  }
  const plugins: PluginOption[] = [patches, browser, resolve]
  if (!options.isBuild) {
    plugins.push({
      name: "little-gatsby:redact-ssr-imports",
      enforce: "post",
      applyToEnvironment: isServer,
      transform: {
        // by content: modules of other plugins (.mdx, svg?react, …) import the JSX runtime too
        filter: { code: REACT_IMPORT_HINT },
        handler: (code, id) => (id.startsWith("\0") ? null : rewriteReactImports(code, id)),
      },
    } satisfies Plugin)
  }
  return plugins
}

/**
 * Packages known not to work with Redact 0.3: react-helmet (and gatsby-plugin-react-helmet) and
 * other react-side-effect users register in `componentWillMount`, which Redact never calls, so they
 * render no title or meta tags at all. Returns a warning, or undefined.
 */
export function redactIncompatibilityWarning(
  directory: string,
  pluginNames: string[],
): string | undefined {
  const found = new Set<string>(pluginNames.filter((name) => name === "gatsby-plugin-react-helmet"))
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"))
    for (const name of ["react-helmet", "react-document-title", "react-side-effect"])
      if (pkg.dependencies?.[name] || pkg.devDependencies?.[name]) found.add(name)
  } catch {}
  if (!found.size) return undefined
  return `${[...found].join(", ")} will not render anything with TanStack Redact: they rely on componentWillMount (react-side-effect), which Redact 0.3 does not call, so pages get no title or meta tags from them. Use Gatsby's Head export instead (see REDACT.md).`
}
