import fs from "node:fs"
import path from "node:path"
import type { ProxyOptions } from "vite"
import { importModule, normalizeModuleExports, resolveApiFile } from "../loader/import-module"
import type { NormalizedConfig } from "../types"
import { reporter } from "../reporter"
import { validateRendererConfig } from "../renderer"
import { normalizeNotFoundPagesOption } from "./not-found-pages"
import { resolveCacheLayout, validateCacheLayout } from "../cache-layout"
import { unknownReactCompilerKeys, validateReactCompilerConfig } from "../vite/react-compiler"

export async function loadConfigFile(
  dir: string,
  base = "gatsby-config",
): Promise<{ file?: string; config: any }> {
  const file = resolveApiFile(dir, base)
  if (!file) return { config: {} }
  try {
    const mod = await importModule(file)
    let config: any = mod?.default ?? mod
    if (
      config &&
      typeof config === "object" &&
      "default" in config &&
      Object.keys(config).length === 1
    )
      config = config.default
    if (typeof config !== "function") config = normalizeModuleExports(mod)
    return { file, config }
  } catch (e) {
    reporter.panic({ id: "10123", context: { sourceMessage: `Error loading "${file}"` }, error: e })
  }
}

function normalizePathPrefix(prefix: unknown): string {
  if (typeof prefix !== "string" || prefix === "" || prefix === "/") return ""
  let p = prefix.trim()
  if (/^https?:\/\//.test(p)) return p.replace(/\/$/, "")
  if (!p.startsWith("/")) p = `/${p}`
  return p.replace(/\/+$/, "")
}

/** Validates and normalizes a gatsby-config object, filling Gatsby's defaults. */
export function normalizeConfig(raw: Record<string, any> = {}): NormalizedConfig {
  const known = new Set([
    "siteMetadata",
    "plugins",
    "flags",
    "pathPrefix",
    "trailingSlash",
    "assetPrefix",
    "graphqlTypegen",
    "polyfill",
    "mapping",
    "jsxRuntime",
    "jsxImportSource",
    "proxy",
    "partytownProxiedURLs",
    "developMiddleware",
    "headers",
    "adapter",
    // little-gatsby extensions
    "datastore",
    "reporter",
    "vite",
    "renderWorkers",
    "parallelQueryRunning",
    "inlinePageData",
    "inlineCss",
    "devSSR",
    "renderer",
    "gatsbyModuleAlias",
    "gqlTada",
    "notFoundPages",
    "cacheLayout",
    "reactCompiler",
    "prefetch",
  ])
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) reporter.warn(`Unknown key "${key}" in gatsby-config. It will be ignored.`)
  }
  const rendererProblems = validateRendererConfig(raw.renderer)
  if (rendererProblems.length)
    reporter.panic(
      `Invalid "renderer" option in gatsby-config:\n- ${rendererProblems.join("\n- ")}`,
    )
  const reactCompilerProblems = validateReactCompilerConfig(raw.reactCompiler)
  if (reactCompilerProblems.length)
    reporter.panic(
      `Invalid "reactCompiler" option in gatsby-config:\n- ${reactCompilerProblems.join("\n- ")}`,
    )
  for (const key of unknownReactCompilerKeys(raw.reactCompiler))
    reporter.warn(
      `Unknown key "${key}" in the reactCompiler option of gatsby-config. It will be ignored.`,
    )
  const cacheLayoutProblems = validateCacheLayout(raw.cacheLayout)
  if (cacheLayoutProblems.length) reporter.panic(cacheLayoutProblems.join("\n"))
  if (raw.plugins !== undefined && !Array.isArray(raw.plugins)) {
    reporter.panic(`"plugins" in gatsby-config must be an array`)
  }
  const gqlTada = raw.gqlTada ?? undefined
  if (
    gqlTada !== undefined &&
    typeof gqlTada !== "boolean" &&
    !(
      typeof gqlTada === "object" &&
      !Array.isArray(gqlTada) &&
      (gqlTada.typesOutputPath === undefined ||
        (typeof gqlTada.typesOutputPath === "string" && gqlTada.typesOutputPath.endsWith(".d.ts")))
    )
  ) {
    reporter.panic(
      `"gqlTada" in gatsby-config must be true, false or { typesOutputPath: "<path>.d.ts" } (the declaration file with the GraphQL types of graphql() queries), got ${JSON.stringify(gqlTada)}`,
    )
  }
  if (typeof gqlTada === "object") {
    for (const key of Object.keys(gqlTada))
      if (key !== "typesOutputPath")
        reporter.warn(
          `Unknown key "${key}" in the gqlTada option of gatsby-config. It will be ignored.`,
        )
  }
  const trailingSlash = raw.trailingSlash ?? "always"
  if (!["always", "never", "ignore"].includes(trailingSlash)) {
    reporter.panic(`"trailingSlash" must be one of "always", "never" or "ignore"`)
  }
  const prefetch = raw.prefetch === true ? "viewport" : (raw.prefetch ?? "viewport")
  if (!["viewport", "intent", false].includes(prefetch)) {
    reporter.panic(
      `"prefetch" in gatsby-config must be "viewport", "intent" or false, got ${JSON.stringify(raw.prefetch)}`,
    )
  }
  const pathPrefix = normalizePathPrefix(raw.pathPrefix)
  const notFound = normalizeNotFoundPagesOption(raw.notFoundPages, { pathPrefix, trailingSlash })
  if (notFound.problems.length)
    reporter.panic(
      `Invalid "notFoundPages" option in gatsby-config:\n- ${notFound.problems.join("\n- ")}`,
    )
  for (const warning of notFound.warnings) reporter.warn(warning)
  let graphqlTypegen: NormalizedConfig["graphqlTypegen"] = false
  if (raw.graphqlTypegen) {
    const opts = typeof raw.graphqlTypegen === "object" ? raw.graphqlTypegen : {}
    graphqlTypegen = {
      typesOutputPath: opts.typesOutputPath ?? "src/gatsby-types.d.ts",
      generateOnBuild: opts.generateOnBuild ?? false,
      documentSearchPaths: opts.documentSearchPaths ?? [
        "./gatsby-node.ts",
        "./plugins/**/gatsby-node.ts",
      ],
    }
  }
  return {
    ...raw,
    siteMetadata: { ...raw.siteMetadata },
    plugins: raw.plugins ?? [],
    pathPrefix,
    assetPrefix: typeof raw.assetPrefix === "string" ? raw.assetPrefix.replace(/\/+$/, "") : "",
    trailingSlash,
    prefetch,
    polyfill: raw.polyfill ?? false,
    jsxRuntime: raw.jsxRuntime ?? "automatic",
    jsxImportSource: raw.jsxImportSource,
    graphqlTypegen,
    gqlTada,
    flags: raw.flags ?? {},
    mapping: raw.mapping ?? {},
    headers: raw.headers ?? [],
    notFoundPages: raw.notFoundPages == null ? undefined : notFound.scopes,
    // (the effective layout: LITTLE_GATSBY_CACHE_LAYOUT takes precedence)
    cacheLayout: resolveCacheLayout(raw.cacheLayout),
  }
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Gatsby's `proxy` option (`{ prefix, url }` or an array of them) as Vite `server.proxy` entries.
 * Like Gatsby, requests below `prefix` go to `url` with their full path (`/api/a` → `${url}/api/a`).
 */
export function proxyToVite(proxy: unknown): Record<string, ProxyOptions> | undefined {
  if (proxy === undefined || proxy === null) return undefined
  const entries = Array.isArray(proxy) ? proxy : [proxy]
  const out: Record<string, ProxyOptions> = {}
  for (const entry of entries) {
    const { prefix, url } = (entry ?? {}) as { prefix?: unknown; url?: unknown }
    const base = typeof prefix === "string" ? prefix.replace(/\/+$/, "") : ""
    // a prefix of "/" would send every request (pages, Vite's modules) to the backend
    if (!base.startsWith("/") || typeof url !== "string" || !url) {
      reporter.panic(
        `Invalid "proxy" in gatsby-config: ${JSON.stringify(entry)}. Each entry needs a "prefix" starting with "/" (other than "/" itself) and a "url", e.g. { prefix: "/api", url: "http://localhost:3000" }.`,
      )
    }
    out[`^${escapeRegExp(base)}/`] = {
      target: url.replace(/\/+$/, ""),
      changeOrigin: true,
    }
  }
  return out
}

/** Warns about gatsby-config options that little-gatsby accepts but does not act on. */
export function reportIgnoredConfig(config: NormalizedConfig) {
  if (Array.isArray(config.headers) && config.headers.length) {
    reporter.warn(
      `The "headers" option in gatsby-config is ignored: little-gatsby builds static files and has no adapters that could apply them. Set the headers in your host's configuration instead (e.g. a "_headers" file, netlify.toml or vercel.json).`,
    )
  }
  if (config.adapter) {
    reporter.warn(
      `The "adapter" option in gatsby-config is ignored: little-gatsby has no adapters. It builds a static site into public/, which any static host can serve; set headers and redirects in the host's configuration.`,
    )
  }
  if (config.graphqlTypegen) {
    reporter.warn(
      `The "graphqlTypegen" option in gatsby-config is ignored: little-gatsby does not generate Gatsby's \`Queries\` types, so "${config.graphqlTypegen.typesOutputPath}" is not created or updated. Instead, queries written as graphql("...") calls are typed from the site's schema with gql.tada, and tags with QueryResult<"QueryName"> from "gatsby" (types in src/gatsby-graphql-env.d.ts) (see "Typed GraphQL" in the little-gatsby README). For \`Queries\` types, run GraphQL Code Generator (@graphql-codegen/cli with the "typescript" and "typescript-operations" plugins) against the /___graphql endpoint of "gatsby develop".`,
    )
  }
}

export function readSitePackageJson(dir: string): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
  } catch {
    return {}
  }
}
