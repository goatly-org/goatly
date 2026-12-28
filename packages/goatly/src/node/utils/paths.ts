import fs from "node:fs"
import path from "node:path"
import { hasFileSuffix } from "../../runtime/file-suffix"
import { createContentDigest } from "./content-digest"

export type TrailingSlash = "always" | "never" | "ignore"

/** Convert Windows backslash paths to slash paths. Same semantics as gatsby-core-utils `slash`. */
export function slash(p: string): string {
  const isExtendedLengthPath = p.startsWith("\\\\?\\")
  if (isExtendedLengthPath) return p
  return p.replace(/\\/g, "/")
}

/**
 * The site's directory, resolved, with the long names of Windows' 8.3 short names (C:/Users/RUNNER~1,
 * e.g. in %TEMP%, is C:/Users/runneradmin). Vite resolves modules to their long names
 * (fs.realpathSync.native): under a root with short names they would be outside it, and Vite
 * refuses to serve a path with short names (the dev server answers 403).
 */
export function siteDirectory(dir: string): string {
  const resolved = path.resolve(dir)
  if (process.platform !== "win32" || !resolved.includes("~")) return resolved
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export function applyTrailingSlashOption(input: string, option: TrailingSlash = "always"): string {
  if (input === "/" || hasFileSuffix(input)) return input
  const hasTrailingSlash = input.endsWith("/")
  if (option === "always") return hasTrailingSlash ? input : `${input}/`
  if (option === "never") {
    return hasTrailingSlash ? input.replace(/\/+$/, "") || "/" : input
  }
  return input
}

/**
 * The URL path the dev server redirects `pathname` (raw, as requested) to so it has the form the
 * trailingSlash option asks for – or null when it already has it. Never a path starting with `//`
 * or `/\`: browsers read such a `Location` as another host (`//evil.example/`).
 *
 * A path whose last segment has a dot may be a file (`/x.png`): like Gatsby's dev server, it gets
 * no slash. (Pages such as `/blog/release-10.0/` are served without the redirect, and the client
 * corrects the URL.)
 */
export function trailingSlashRedirect(pathname: string, option?: TrailingSlash): string | null {
  if (!pathname.startsWith("/") || /^\/[/\\]/.test(pathname)) return null
  if (pathname.slice(pathname.lastIndexOf("/")).includes(".")) return null
  const canonical = applyTrailingSlashOption(pathname, option)
  return canonical !== pathname ? canonical : null
}

/**
 * A page path that `path.join` leaves as it is: `/`, or `/a/b/` with segments that are not empty,
 * don't start with a dot (`.`, `..`) and have no backslash, and whose last one doesn't end with
 * `.html` (that one names the HTML file). The output paths of these pages are concatenated: builds
 * compute them for every page several times (to check, write and clean up its files), and
 * `path.join` normalizes the whole path each time.
 */
const PLAIN_PAGE_PATH = /^\/(?:[^/\\.][^/\\]*\/)*$/
/** POSIX paths (`path.join` uses backslashes on Windows) */
const POSIX = path.sep === "/"
/** the last directory checked by `isPlainDir` (one public directory per build) */
let plainDir: string | undefined
/** an absolute directory that `path.join` leaves as it is (no trailing slash, nothing to resolve) */
function isPlainDir(dir: string): boolean {
  if (dir === plainDir && plainDir !== undefined) return true
  if (!POSIX || !path.isAbsolute(dir) || dir.length < 2 || path.normalize(dir) !== dir) return false
  if (dir.endsWith("/")) return false
  plainDir = dir
  return true
}
const isPlain = (dir: string, pagePath: string) =>
  isPlainDir(dir) && PLAIN_PAGE_PATH.test(pagePath) && !pagePath.endsWith(".html/")

/** `/blog/hello/` → `blog/hello/index.html`, `/404.html` → `404.html` */
export function generateHtmlPath(dir: string, pagePath: string): string {
  if (isPlain(dir, pagePath)) return `${dir}${pagePath}index.html`
  let outputFileName = pagePath.replace(/^(\/|\\)/, "")
  if (path.extname(outputFileName) !== ".html") {
    outputFileName = path.join(outputFileName, "index.html")
  }
  return path.join(dir, outputFileName)
}

/** `/` → `index`, `/blog/` → `blog`, used for page-data paths. */
function fixedPagePath(pagePath: string): string {
  return pagePath === "/" ? "index" : pagePath
}

export function generatePageDataPath(publicDir: string, pagePath: string): string {
  if (pagePath !== "/" && isPlain(publicDir, pagePath))
    return `${publicDir}/page-data${pagePath}page-data.json`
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

/**
 * Page paths whose segments are too long for a file name (`ENAMETOOLONG` when the page's HTML or
 * page-data.json is written). Same as Gatsby's `truncatePath`: such a segment keeps its first 50
 * characters and the rest is replaced by its content digest. createPage stores the page at the
 * shortened path, and deletePage shortens the path it gets the same way. (Idempotent: a shortened
 * segment has 82 characters.)
 */
const MAX_PATH_SEGMENT_LENGTH = 255
const SLICING_INDEX = 50
const pathSegmentRe = /[^/]+/g
// macOS (APFS, HFS+) and Windows (NTFS, exFAT, ReFS) limit file names to 255 UTF-16 code units,
// other file systems (ext4, btrfs, xfs, ZFS, ...) to 255 bytes
const countsUtf16Units = process.platform === "darwin" || process.platform === "win32"
/** The unit segmentLength counts in ("characters" or "bytes") */
export const segmentLengthUnit: "characters" | "bytes" = countsUtf16Units ? "characters" : "bytes"
export const segmentLength = (segment: string): number =>
  countsUtf16Units ? segment.length : Buffer.byteLength(segment)
const isNameTooLong = (segment: string): boolean => segmentLength(segment) > MAX_PATH_SEGMENT_LENGTH

export function tooLongSegmentsInPath(pagePath: string): string[] {
  return (pagePath.match(pathSegmentRe) ?? []).filter(isNameTooLong)
}

export function truncatePath(pagePath: string): string {
  return pagePath.replace(pathSegmentRe, (segment) =>
    isNameTooLong(segment)
      ? segment.slice(0, SLICING_INDEX) + createContentDigest(segment.slice(SLICING_INDEX))
      : segment,
  )
}
