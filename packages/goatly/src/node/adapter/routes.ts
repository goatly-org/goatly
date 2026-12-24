import fs from "node:fs"
import path from "node:path"
import { rankRoute } from "../../runtime/router/utils"
import type { NormalizedConfig, Page, Redirect } from "../types"
import {
  applyTrailingSlashOption,
  generateHtmlPath,
  generatePageDataPath,
  slash,
} from "../utils/paths"
import {
  BASE_HEADERS,
  createHeaderResolver,
  MUST_REVALIDATE_HEADERS,
  PERMANENT_CACHING_HEADERS,
} from "./headers"
import type { HeaderRoute, HeaderRule, Headers, Route } from "./types"

/** Netlify's and Cloudflare's configuration in public/: read by the host, not served */
const HOST_FILES = ["_headers", "_redirects"]

/** the files in `dir`, relative to it with slashes, but for those that `skip` has */
function listFiles(dir: string, skip: Set<string>): string[] {
  const files: string[] = []
  const walk = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const file = `${relative}${entry.name}`
      if (entry.isDirectory()) walk(`${file}/`)
      else if (
        !skip.has(file) &&
        (entry.isFile() ||
          fs.statSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile() === true)
      )
        files.push(file)
    }
  }
  walk("")
  return files
}

/** the headers of a file that is no page */
function fileHeaders(file: string, hashedFiles: Set<string>): Headers {
  if (hashedFiles.has(file) || /^(?:static|_gatsby\/(?:image|file))\//.test(file))
    return PERMANENT_CACHING_HEADERS
  if (/^(?:page-data|~partytown)\/|^chunk-map\.json$/.test(file)) return MUST_REVALIDATE_HEADERS
  return BASE_HEADERS
}

export interface RoutesInput {
  publicDir: string
  config: Pick<NormalizedConfig, "headers" | "pathPrefix" | "trailingSlash">
  prefixPaths: boolean
  pages: Iterable<Page>
  redirects: Redirect[]
  /** the bundles' files with a content hash in their name, relative to public/ */
  hashedFiles: Set<string>
  /** paths of the site sections' 404 pages: a matchPath of theirs is no client-only route */
  notFoundPages: Set<string>
}

/**
 * What an adapter gets of the build: a route for every page, page-data.json, redirect and other
 * file in public/, the most specific first, and the headers by path. A large site has hundreds of
 * thousands of routes (three per page): built once, when the adapter asks for them.
 */
export function createRoutes(input: RoutesInput): {
  routes: Route[]
  headerRoutes: HeaderRoute[]
  headerRules: HeaderRule[]
} {
  const { config, publicDir } = input
  const prefix = input.prefixPaths ? config.pathPrefix : ""
  const withPrefix = (p: string) =>
    !prefix || p === prefix || p.startsWith(`${prefix}/`) ? p : `${prefix}${p}`
  const resolver = createHeaderResolver(config.headers, prefix)
  const headerRoutes = [...resolver.defaults]
  const ranked: Array<{ route: Route; score: number }> = []
  const add = (route: Route) => {
    const { headers, custom } = resolver.resolve(route.path, route.headers)
    route.headers = headers
    if (custom.length) headerRoutes.push({ path: route.path, headers: custom })
    ranked.push({ route, score: rankRoute(route.path) })
  }
  const addFile = (path: string, file: string, headers: Headers) =>
    add({ path, type: "static", filePath: `public/${file}`, headers })

  const skipped = new Set(HOST_FILES)
  for (const page of input.pages) {
    // (Gatsby's form of a named wildcard: /app/*rest → /app/*)
    const routePath =
      page.matchPath && !input.notFoundPages.has(page.path)
        ? page.matchPath.replace(/\*.+$/, "*")
        : page.path
    const html = slash(generateHtmlPath("", page.path))
    const pageData = slash(generatePageDataPath("", page.path))
    skipped.add(html).add(pageData)
    addFile(
      prefix + applyTrailingSlashOption(routePath, config.trailingSlash),
      html,
      MUST_REVALIDATE_HEADERS,
    )
    addFile(
      `${prefix}/${slash(generatePageDataPath("", routePath))}`,
      pageData,
      MUST_REVALIDATE_HEADERS,
    )
  }

  for (const redirect of input.redirects) {
    const {
      fromPath,
      toPath,
      statusCode,
      isPermanent,
      ignoreCase = true,
      redirectInBrowser: _,
      ...platformSpecific
    } = redirect
    add({
      // (a URL of another host stays as it is)
      path: /^https?:\/\//.test(fromPath)
        ? fromPath
        : withPrefix(fromPath.startsWith("/") ? fromPath : `/${fromPath}`),
      type: "redirect",
      toPath,
      status: statusCode ?? (isPermanent ? 301 : 302),
      ignoreCase,
      headers: BASE_HEADERS,
      ...platformSpecific,
    })
  }

  for (const file of listFiles(publicDir, skipped))
    // (files that an adapter moved below the prefix, in an earlier build, have it already)
    addFile(withPrefix(`/${file}`), file, fileHeaders(file, input.hashedFiles))

  // (by code units, not localeCompare: many times faster, and the same on every machine)
  ranked.sort(
    (a, b) =>
      b.score - a.score || (a.route.path < b.route.path ? -1 : a.route.path > b.route.path ? 1 : 0),
  )
  return { routes: ranked.map((r) => r.route), headerRoutes, headerRules: resolver.rules }
}
