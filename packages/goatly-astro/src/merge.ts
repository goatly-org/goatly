/**
 * The build: goatly builds into its own output directory (`public/`, which keeps its incremental
 * builds), and its output is copied into Astro's. Astro's files win, and a page both built is
 * Astro's.
 */
import fs from "node:fs"
import path from "node:path"

export interface MergeOptions {
  /** goatly's output directory */
  goatlyDir: string
  /** Astro's output directory (of its static files) */
  astroDir: string
  /** the paths of goatly's pages */
  pagePaths: readonly string[]
  /** the pages Astro generated, as `astro:build:done` lists them (`about/`, `notes/first/`, ``) */
  astroPages: readonly string[]
  /** what tells goatly's browser runtime that a page is the host's (`host.HOST_PAGE_DATA`) */
  hostPageData: string
}

export interface MergeResult {
  /** files copied into Astro's output */
  copied: number
  /** files that Astro's output already had (its version is kept) */
  kept: number
  /** pages both goatly and Astro built: Astro's are kept (page paths of goatly) */
  shadowed: string[]
}

/** `index.html` of a page in an output directory, as goatly writes it (and Astro by default) */
function htmlFileOf(pagePath: string): string {
  const clean = pagePath.replace(/^\/+|\/+$/g, "")
  if (/\.html?$/.test(clean)) return clean
  return clean ? `${clean}/index.html` : "index.html"
}

/** Astro's file for the same URL with `build.format: "file"`: `about.html` for `/about/` */
function htmlFileFormatOf(pagePath: string): string | undefined {
  const clean = pagePath.replace(/^\/+|\/+$/g, "")
  return clean && !/\.html?$/.test(clean) ? `${clean}.html` : undefined
}

function pageDataFileOf(pagePath: string): string {
  const clean = pagePath.replace(/^\/+|\/+$/g, "")
  return `page-data/${clean || "index"}/page-data.json`
}

const toPosix = (file: string) => file.split(path.sep).join("/")

function* walk(dir: string, base = dir): Generator<string> {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full, base)
    else if (entry.isFile() || entry.isSymbolicLink()) yield toPosix(path.relative(base, full))
  }
}

/**
 * The pages of goatly that Astro built too: Astro's output has their HTML file. Their HTML and
 * page-data are not copied – without page-data goatly's browser runtime has no such page, so a
 * `<Link>` to it loads Astro's document instead of rendering goatly's page.
 */
export function findShadowedPages(pagePaths: readonly string[], astroDir: string): string[] {
  return pagePaths.filter((pagePath) => {
    const alternative = htmlFileFormatOf(pagePath)
    return (
      fs.existsSync(path.join(astroDir, htmlFileOf(pagePath))) ||
      (alternative !== undefined && fs.existsSync(path.join(astroDir, alternative)))
    )
  })
}

/**
 * Copies goatly's output into Astro's without overwriting a file, and marks Astro's pages for
 * goatly's browser runtime: where the page-data of a page would be, a marker says that the page is
 * the host's, so a `<Link>` to it (and its prefetching) loads the document without a failed
 * request for page-data.
 */
export function mergeOutput(options: MergeOptions): MergeResult {
  const { goatlyDir, astroDir, pagePaths } = options
  const shadowed = findShadowedPages(pagePaths, astroDir)
  const skip = new Set<string>()
  for (const pagePath of shadowed) {
    skip.add(htmlFileOf(pagePath))
    skip.add(pageDataFileOf(pagePath))
  }
  let copied = 0
  let kept = 0
  const madeDirs = new Set<string>()
  const ensureDir = (file: string) => {
    const dir = path.dirname(file)
    if (madeDirs.has(dir)) return
    fs.mkdirSync(dir, { recursive: true })
    madeDirs.add(dir)
  }
  for (const file of walk(goatlyDir)) {
    if (skip.has(file)) continue
    // (Vite's build metadata of goatly's client build, not part of the site)
    if (file.startsWith(".vite/")) continue
    const target = path.join(astroDir, file)
    if (fs.existsSync(target)) {
      kept++
      continue
    }
    ensureDir(target)
    // (a copy-on-write clone where the file system has them. Not a hard link: goatly overwrites
    // its pages in place, which would change the files of an earlier output too)
    fs.copyFileSync(path.join(goatlyDir, file), target, fs.constants.COPYFILE_FICLONE)
    copied++
  }
  for (const astroPage of options.astroPages) {
    // (pages only: `feed.json`, `rss.xml` are endpoints)
    if (/\.[a-z0-9]+$/i.test(astroPage) && !/\.html?$/i.test(astroPage)) continue
    const marker = path.join(astroDir, pageDataFileOf(astroPage.replace(/\.html?$/i, "")))
    if (fs.existsSync(marker)) continue
    ensureDir(marker)
    fs.writeFileSync(marker, options.hostPageData)
  }
  return { copied, kept, shadowed }
}
