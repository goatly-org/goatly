import fs from "node:fs"
import path from "node:path"
import type { ProxyOptions } from "vite"
import { importModule, normalizeModuleExports, resolveApiFile } from "../loader/import-module"
import type { NormalizedConfig } from "../types"
import { reporter } from "../reporter"
import { validateRendererConfig } from "../renderer"
import { normalizeNotFoundPagesOption } from "./not-found-pages"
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
    // goatly extensions
    "datastore",
    "reporter",
    "vite",
    "renderWorkers",
    "parallelQueryRunning",
    "inlinePageData",
    "inlineCss",
    "generatorMeta",
    "devSSR",
    "renderer",
    "gatsbyModuleAlias",
    "gqlTada",
    "notFoundPages",
    "reactCompiler",
    "prefetch",
    "viewTransitions",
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
  const viewTransitions = raw.viewTransitions ?? false
  if (typeof viewTransitions !== "boolean") {
    reporter.panic(
      `"viewTransitions" in gatsby-config must be true or false, got ${JSON.stringify(raw.viewTransitions)}`,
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
  validateHosting(raw)
  return {
    ...raw,
    siteMetadata: { ...raw.siteMetadata },
    plugins: raw.plugins ?? [],
    pathPrefix,
    assetPrefix: typeof raw.assetPrefix === "string" ? raw.assetPrefix.replace(/\/+$/, "") : "",
    trailingSlash,
    prefetch,
    viewTransitions,
    polyfill: raw.polyfill ?? false,
    jsxRuntime: raw.jsxRuntime ?? "automatic",
    jsxImportSource: raw.jsxImportSource,
    graphqlTypegen,
    gqlTada,
    flags: raw.flags ?? {},
    mapping: raw.mapping ?? {},
    headers: raw.headers ?? [],
    notFoundPages: raw.notFoundPages == null ? undefined : notFound.scopes,
  }
}

/** Stops the build on `headers` and an `adapter` that can't work */
function validateHosting({ headers, adapter }: Record<string, any>) {
  const validHeaders =
    headers == null ||
    (Array.isArray(headers) &&
      headers.every(
        (rule) =>
          typeof rule?.source === "string" &&
          Array.isArray(rule.headers) &&
          rule.headers.every((h: any) => typeof h?.key === "string" && typeof h.value === "string"),
      ))
  if (!validHeaders)
    reporter.panic(
      `"headers" in gatsby-config must be a list of { source: "/path/*", headers: [{ key: "name", value: "value" }] }`,
    )
  if (typeof adapter === "function")
    reporter.panic(
      `"adapter" in gatsby-config is a function: call it, e.g. adapter: adapter() instead of adapter: adapter`,
    )
  if (adapter && (typeof adapter.name !== "string" || typeof adapter.adapt !== "function"))
    reporter.panic(
      `"adapter" in gatsby-config must be an object with a "name" and an "adapt" function`,
    )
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

/** Warns about gatsby-config options that goatly accepts but does not act on. */
export function reportIgnoredConfig(config: NormalizedConfig) {
  if (config.graphqlTypegen) {
    reporter.warn(
      `The "graphqlTypegen" option in gatsby-config is ignored: goatly does not generate Gatsby's \`Queries\` types, so "${config.graphqlTypegen.typesOutputPath}" is not created or updated. Instead, queries written as graphql("...") calls are typed from the site's schema with gql.tada, and tags with QueryResult<"QueryName"> from "gatsby" (types in src/gatsby-graphql-env.d.ts) (see "Typed GraphQL" in the goatly README). For \`Queries\` types, run GraphQL Code Generator (@graphql-codegen/cli with the "typescript" and "typescript-operations" plugins) against the /___graphql endpoint of "gatsby develop".`,
    )
  }
}

/** Warns when nothing applies the `headers` of gatsby-config. */
export function reportUnusedHeaders(config: NormalizedConfig) {
  if (config.headers.length)
    reporter.warn(
      `The "headers" option in gatsby-config has no effect without an adapter for your host (the "adapter" option, e.g. gatsby-adapter-netlify, @goatly/adapter-cloudflare or @goatly/adapter-vercel). Add one, or set the headers in your host's configuration instead (e.g. a "_headers" file, netlify.toml or vercel.json).`,
    )
}

export function readSitePackageJson(dir: string): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
  } catch {
    return {}
  }
}
