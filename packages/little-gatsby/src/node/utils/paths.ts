import path from "node:path"

export type TrailingSlash = "always" | "never" | "ignore"

/** Convert Windows backslash paths to slash paths. Same semantics as gatsby-core-utils `slash`. */
export function slash(p: string): string {
  const isExtendedLengthPath = p.startsWith("\\\\?\\")
  if (isExtendedLengthPath) return p
  return p.replace(/\\/g, "/")
}

export function applyTrailingSlashOption(input: string, option: TrailingSlash = "always"): string {
  if (input === "/") return input
  const hasTrailingSlash = input.endsWith("/")
  if (option === "always") {
    // file-like paths (e.g. /404.html, /sitemap.xml) keep their name
    const lastSegment = input.split("/").pop() ?? ""
    if (hasTrailingSlash || /\.[a-z0-9]+$/i.test(lastSegment)) return input
    return `${input}/`
  }
  if (option === "never") {
    return hasTrailingSlash ? input.replace(/\/+$/, "") || "/" : input
  }
  return input
}

/**
 * The URL path the dev server redirects `pathname` (raw, as requested) to so it has the form the
 * trailingSlash option asks for – or null when it already has it. Never a path starting with `//`
 * or `/\`: browsers read such a `Location` as another host (`//evil.example/`).
 */
export function trailingSlashRedirect(pathname: string, option?: TrailingSlash): string | null {
  if (!pathname.startsWith("/") || /^\/[/\\]/.test(pathname)) return null
  const canonical = applyTrailingSlashOption(pathname, option)
  return canonical !== pathname ? canonical : null
}

/** Normalizes a page path for lookups: ensures a leading slash and strips pathPrefix. */
export function stripPrefix(p: string, prefix = ""): string {
  if (!prefix) return p
  if (p === prefix) return "/"
  if (p.startsWith(`${prefix}/`)) return p.slice(prefix.length)
  return p
}

/** `/blog/hello/` → `blog/hello/index.html`, `/404.html` → `404.html` */
export function generateHtmlPath(dir: string, pagePath: string): string {
  let outputFileName = pagePath.replace(/^(\/|\\)/, "")
  if (path.extname(outputFileName) !== ".html") {
    outputFileName = path.join(outputFileName, "index.html")
  }
  return path.join(dir, outputFileName)
}

/** `/` → `index`, `/blog/` → `blog`, used for page-data paths. */
export function fixedPagePath(pagePath: string): string {
  return pagePath === "/" ? "index" : pagePath
}

export function generatePageDataPath(publicDir: string, pagePath: string): string {
  return path.join(
    publicDir,
    "page-data",
    fixedPagePath(pagePath).replace(/^\/|\/$/g, ""),
    "page-data.json",
  )
}

/** Gatsby compatible component chunk name, e.g. `component---src-pages-index-tsx`. */
const chunkNames = new Map<string, string>()

export function generateComponentChunkName(
  componentPath: string,
  directory: string,
  kind = "component",
): string {
  const key = `${kind}\0${directory}\0${componentPath}`
  let cached = chunkNames.get(key)
  if (cached === undefined) {
    cached = computeComponentChunkName(componentPath, directory, kind)
    if (chunkNames.size >= 10_000) chunkNames.clear()
    chunkNames.set(key, cached)
  }
  return cached
}

function computeComponentChunkName(componentPath: string, directory: string, kind: string) {
  const [componentFile, query] = componentPath.split("?__contentFilePath=")
  let name = slash(path.relative(directory, componentFile!))
  if (query) name += `-${slash(path.relative(directory, query))}`
  name = name
    .replace(/[^a-zA-Z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  // Avoid crazy long chunk names (file name limits)
  if (name.length > 180) {
    name = `${name.slice(0, 100)}-${simpleHash(name)}`
  }
  return `${kind}---${name}`
}

function simpleHash(s: string): string {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

export function isRelativeOrAbsolute(p: string): boolean {
  return p.startsWith(".") || path.isAbsolute(p)
}
