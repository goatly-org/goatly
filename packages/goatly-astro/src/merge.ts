/**
 * The build: goatly builds into its own output directory (`public/`, which keeps its incremental
 * builds), and its output is copied into Astro's. Astro's files win, and a page both built is
 * Astro's.
 */
import fs from "node:fs"
import path from "node:path"
import type { HostPage } from "goatly/node"
import { slash } from "./paths"

export interface MergeOptions {
  /** goatly's output directory */
  goatlyDir: string
  /** Astro's output directory (of its static files) */
  astroDir: string
  /** goatly's pages with the files it wrote for them (`host.getPages()`) */
  pages: readonly HostPage[]
  /** the pages Astro generated, as `astro:build:done` lists them (`about/`, `notes/first/`, ``) */
  astroPages: readonly string[]
}

export interface MergeResult {
  /** files copied into Astro's output */
  copied: number
  /** pages both goatly and Astro built: Astro's are kept (page paths of goatly) */
  shadowed: string[]
}

/** a page's URL without its slashes: `about` for goatly's `/about/` and Astro's `about/` or `about` */
const urlKey = (pagePath: string) => pagePath.replace(/^\/+|\/+$/g, "")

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
    else if (entry.isFile() || entry.isSymbolicLink()) yield slash(path.relative(base, full))
  }
}

/**
 * The pages of goatly that Astro built too. Their HTML and page-data are not copied: without its
 * page-data goatly's browser runtime has no such page, so a `<Link>` to it loads Astro's document
 * instead of rendering goatly's page.
 */
export function findShadowedPages(
  pages: readonly HostPage[],
  astroPages: readonly string[],
): HostPage[] {
  const astro = new Set(astroPages.map(urlKey))
  return pages.filter((page) => astro.has(urlKey(page.path)))
}

/** Copies goatly's output into Astro's without overwriting a file. */
export function mergeOutput(options: MergeOptions): MergeResult {
  const { goatlyDir, astroDir } = options
  const shadowed = findShadowedPages(options.pages, options.astroPages)
  const skip = new Set(shadowed.flatMap((page) => [page.htmlFile, page.pageDataFile]))
  let copied = 0
  const madeDirs = new Set<string>()
  for (const file of walk(goatlyDir)) {
    // (.vite: the build metadata of goatly's client build, not part of the site)
    if (skip.has(file) || file.startsWith(".vite/")) continue
    const target = path.join(astroDir, file)
    const dir = path.dirname(target)
    if (!madeDirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true })
      madeDirs.add(dir)
    }
    try {
      // EXCL: a file Astro wrote is kept. FICLONE: a copy-on-write clone where the file system has
      // them (not a hard link: goatly overwrites its pages in place, which would change the files
      // of an earlier output too)
      fs.copyFileSync(
        path.join(goatlyDir, file),
        target,
        fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE,
      )
      copied++
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
    }
  }
  return { copied, shadowed: shadowed.map((page) => page.path) }
}
