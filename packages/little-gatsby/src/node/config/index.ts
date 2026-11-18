import fs from "node:fs"
import path from "node:path"
import { importModule, normalizeModuleExports, resolveApiFile } from "../loader/import-module"
import type { NormalizedConfig } from "../types"
import { reporter } from "../reporter"
import { validateRendererConfig } from "../renderer"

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
  ])
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) reporter.warn(`Unknown key "${key}" in gatsby-config. It will be ignored.`)
  }
  const rendererProblems = validateRendererConfig(raw.renderer)
  if (rendererProblems.length)
    reporter.panic(
      `Invalid "renderer" option in gatsby-config:\n- ${rendererProblems.join("\n- ")}`,
    )
  if (raw.plugins !== undefined && !Array.isArray(raw.plugins)) {
    reporter.panic(`"plugins" in gatsby-config must be an array`)
  }
  const trailingSlash = raw.trailingSlash ?? "always"
  if (!["always", "never", "ignore"].includes(trailingSlash)) {
    reporter.panic(`"trailingSlash" must be one of "always", "never" or "ignore"`)
  }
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
    pathPrefix: normalizePathPrefix(raw.pathPrefix),
    assetPrefix: typeof raw.assetPrefix === "string" ? raw.assetPrefix.replace(/\/+$/, "") : "",
    trailingSlash,
    polyfill: raw.polyfill ?? false,
    jsxRuntime: raw.jsxRuntime ?? "automatic",
    jsxImportSource: raw.jsxImportSource,
    graphqlTypegen,
    flags: raw.flags ?? {},
    mapping: raw.mapping ?? {},
    headers: raw.headers ?? [],
  }
}

export function readSitePackageJson(dir: string): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
  } catch {
    return {}
  }
}
