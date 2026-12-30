import path from "node:path"
import type { IAdapter } from "gatsby"
import { createHeaderRules, formatHeaders, MAX_HEADER_RULES } from "./headers"
import { block, readOwnLines, writeLines } from "./host-files"
import { encodePath, isPattern, type StaticRoute } from "./paths"
import { createRedirects, formatRedirect } from "./redirects"
import { missingSettings } from "./wrangler"

const NAME = "@goatly/adapter-cloudflare"

const isPath = (line: string) => /^\s*(?:\/|https:\/\/)/.test(line)
const isRule = (line: string) => /^\s*[^\s#]/.test(line)

export default function cloudflare(): IAdapter {
  return {
    name: NAME,
    // (no `cache`: Cloudflare keeps .cache and public itself, for sites that depend on "gatsby")
    config: () => ({ pluginsToDisable: ["gatsby-plugin-cloudflare-pages"] }),
    adapt({ routesManifest, headerRoutes, headerRules, trailingSlash, reporter }) {
      const directory = process.cwd()
      // the first one is for all paths of the site, with the prefix if the build has one
      const prefix = headerRoutes[0]!.path.replace(/\/\*$/, "")
      const dropSlash = trailingSlash === "never"
      const staticRoutes = routesManifest.filter((r): r is StaticRoute => r.type === "static")
      const warnings: string[] = []

      const headersFile = path.join(directory, "public/_headers")
      const ownHeaders = readOwnLines(headersFile)
      const ownNames = ownHeaders
        .filter((line) => isRule(line) && !isPath(line))
        .map((line) =>
          line
            .replace(/^\s*(?:! )?/, "")
            .replace(/\s*(?::.*)?$/, "")
            .toLowerCase(),
        )
      const rules = createHeaderRules({
        headerRoutes,
        headerRules,
        staticRoutes,
        prefix,
        dropSlash,
        ownNames: new Set(ownNames),
      })
      const ownPaths = new Set(ownHeaders.filter(isPath).map((line) => encodePath(line.trim())))
      // Pages only takes the last block of a path: the site's own ones get the adapter's lines
      const headerLines = ownHeaders.flatMap((line) => {
        const values = isPath(line) ? rules.get(encodePath(line.trim())) : undefined
        if (!values) return [line]
        const own = encodePath(line.trim())
        rules.delete(own)
        return [line, ...block(formatHeaders(own, values))]
      })
      const fitting = [...rules].slice(0, Math.max(0, MAX_HEADER_RULES - ownPaths.size))
      if (fitting.length < rules.size)
        warnings.push(
          `Left out the headers of ${rules.size - fitting.length} paths, as Cloudflare takes ${MAX_HEADER_RULES} rules. Use wildcards in the "headers" of gatsby-config.`,
        )
      writeLines(headersFile, [
        ...headerLines,
        ...block(fitting.flatMap(([p, values]) => [p, ...formatHeaders(p, values)])),
      ])

      const redirectsFile = path.join(directory, "public/_redirects")
      const ownRedirects = readOwnLines(redirectsFile)
      const pathOf = (line: string) => encodePath(line.trim().split(/\s+/)[0]!)
      const redirects = createRedirects({
        routes: routesManifest,
        prefix,
        dropSlash,
        ownPaths: ownRedirects.filter(isRule).map(pathOf),
      })
      warnings.push(...redirects.warnings)
      // rules without patterns after one with a pattern would count as patterns
      const firstPattern = ownRedirects.findIndex((line) => isRule(line) && isPattern(pathOf(line)))
      const split = firstPattern === -1 ? ownRedirects.length : firstPattern
      writeLines(redirectsFile, [
        ...ownRedirects.slice(0, split),
        ...block(redirects.static.map(formatRedirect)),
        ...ownRedirects.slice(split),
        ...block(redirects.dynamic.map(formatRedirect)),
      ])

      const missing = missingSettings(directory, {
        notFoundPage: staticRoutes.some((route) => route.filePath === "public/404.html"),
        dropSlash,
        prefix,
      })
      if (missing)
        warnings.push(`Add to the assets in ${missing.file}: ${missing.settings.join(", ")}`)
      for (const warning of warnings) reporter.warn(`${NAME}: ${warning}`)
    },
  }
}
