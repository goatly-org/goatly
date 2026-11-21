import type { AliasOptions, InlineConfig, Plugin, UserConfig } from "vite"
import { store } from "../redux"
import { BROWSER_APIS } from "../plugins/api-list"
import { runtimeNotFoundPages } from "../not-found-pages"
import { getRenderer, getRendererHeadMode, reactRenderer } from "../renderer"
import type { ViteStage } from "./config"

/** the flags of runtime/build-flags.ts that turn off parts of the runtime (all but `__LG_BROWSER__`) */
const RUNTIME_PARTS = [
  ...BROWSER_APIS.map((api) => `__LG_API_${api}__`),
  "__LG_ANY_BROWSER_API__",
  "__LG_MATCH_PATHS__",
  "__LG_BROWSER_REDIRECTS__",
  "__LG_NOT_FOUND_SECTIONS__",
]

/**
 * The `define`s with which a build leaves out the runtime code the site does not use (see
 * runtime/build-flags.ts):
 * - the browser bundle: `__LG_API_<name>__` for each gatsby-browser API, whether a plugin or the
 *   site implements it (a gatsby-browser file whose exports static analysis cannot see counts as
 *   implementing all of them), `__LG_ANY_BROWSER_API__` (any of them), `__LG_MATCH_PATHS__`,
 *   `__LG_BROWSER_REDIRECTS__`, `__LG_NOT_FOUND_SECTIONS__`, and `__LG_BROWSER__`
 * - both bundles: `__LG_HEAD_MODE__`, the renderer's head mode when Node knows it (react-dom 19:
 *   "hoist", so the `Head` sync of react-dom 18 is left out; see `Renderer.headMode`)
 *
 * The SSR bundle keeps every part (its size does not matter, and it runs the gatsby-ssr APIs,
 * e.g. its own wrapRootElement), and so does the browser bundle with
 * `LITTLE_GATSBY_FULL_RUNTIME=true`, e.g. for a gatsby-browser file that static analysis gets
 * wrong. develop gets no defines (plugins, pages and redirects change while it runs): there the
 * runtime finds them undefined and keeps every part too.
 */
export function buildFlagDefines(
  stage: ViteStage,
  state = store.getState(),
): Record<string, string> {
  if (stage !== "build-javascript" && stage !== "build-html") return {}
  const full = process.env.LITTLE_GATSBY_FULL_RUNTIME === "true"
  const defines: Record<string, string> = { __LG_BROWSER__: String(stage === "build-javascript") }
  const headMode = full ? undefined : getRendererHeadMode(state.program.directory)
  if (headMode) defines.__LG_HEAD_MODE__ = JSON.stringify(headMode)
  if (stage === "build-html" || full) {
    for (const flag of RUNTIME_PARTS) defines[flag] = "true"
    return defines
  }

  let anyApi = false
  for (const api of BROWSER_APIS) {
    const used = state.flattenedPlugins.some(
      (p) => p.browserExportsUnknown || p.browserAPIs.includes(api),
    )
    defines[`__LG_API_${api}__`] = String(used)
    anyApi ||= used
  }
  defines.__LG_ANY_BROWSER_API__ = String(anyApi)
  let matchPaths = false
  for (const page of state.pages.values()) {
    if (page.matchPath) {
      matchPaths = true
      break
    }
  }
  defines.__LG_MATCH_PATHS__ = String(matchPaths)
  defines.__LG_BROWSER_REDIRECTS__ = String(state.redirects.some((r) => r.redirectInBrowser))
  defines.__LG_NOT_FOUND_SECTIONS__ = String(runtimeNotFoundPages(state).length > 0)
  return defines
}

/** whether an alias (Vite's `resolve.alias`) replaces `specifier` */
function aliased(alias: AliasOptions | undefined, specifier: string): boolean {
  const entries = Array.isArray(alias)
    ? alias.map((a) => a.find)
    : Object.keys((alias ?? {}) as Record<string, string>)
  return entries.some((find) =>
    typeof find === "string"
      ? specifier === find || specifier.startsWith(`${find}/`)
      : find.test(specifier),
  )
}

/**
 * The built-in renderer's head mode in `__LG_HEAD_MODE__` is that of the site's react-dom. Not
 * when the Vite config aliases `react-dom` to another module (e.g. preact/compat through an
 * `onCreateWebpackConfig` alias, gatsby-config `vite` or a Vite plugin): its head mode is then
 * decided at runtime, from that module.
 */
export function dropAliasedHeadMode(config: InlineConfig | UserConfig): void {
  const define = config.define as Record<string, unknown> | undefined
  if (define?.__LG_HEAD_MODE__ === undefined || getRenderer() !== reactRenderer) return
  if (aliased(config.resolve?.alias, "react-dom")) delete define.__LG_HEAD_MODE__
}

/**
 * Runs `dropAliasedHeadMode` on the config the other plugins' `config` hooks returned, so it also
 * sees an alias a Vite plugin adds there (e.g. `@preact/preset-vite`'s react-dom → preact/compat).
 */
export function headModeAliasPlugin(): Plugin {
  return {
    name: "little-gatsby:head-mode-alias",
    enforce: "post",
    config: {
      order: "post",
      handler(config) {
        dropAliasedHeadMode(config)
      },
    },
  }
}
