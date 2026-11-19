import MagicString from "magic-string"
import { parseSync } from "oxc-parser"
import type { Plugin, PluginOption } from "vite"
import { REQUIRED_REDACT_FEATURES, type RedactOptions } from "./options"
import { patchRedactFile, REDACT_FILE_FILTER } from "./redact-patches"
import { REDACT_INSTALL_HINT, REDACT_SPECIFIERS } from "./specifiers"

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
  config?: RedactOptions
  /** `redactFiles(root)` */
  files: Map<string, string>
  /** reports a patch that does not apply */
  warn: (message: string) => void
}): Promise<PluginOption[]> {
  let redact: typeof import("@tanstack/redact/vite").redact
  try {
    ;({ redact } = await import("@tanstack/redact/vite"))
  } catch (e) {
    throw new Error(`${REDACT_INSTALL_HINT}\n(${String(e)})`, { cause: e })
  }
  const { files, warn } = options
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
  // little-gatsby-redact's fixes of Redact (see redact-patches.ts), in every environment
  const patches: Plugin = {
    name: "little-gatsby:redact-patches",
    enforce: "pre",
    transform: {
      filter: { id: REDACT_FILE_FILTER },
      handler(code, id) {
        const patched = patchRedactFile(id, code, warn)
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
