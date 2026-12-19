import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { findShadowedPages, mergeOutput } from "../src/merge"

const dirs: string[] = []

function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-astro-merge-"))
  dirs.push(dir)
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

function list(dir: string, base = dir): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? list(path.join(dir, entry.name), base)
        : [path.relative(base, path.join(dir, entry.name)).split(path.sep).join("/")],
    )
    .sort()
}

const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8")

/** a page of goatly's with its files, as `host.getPages()` gives it */
const page = (pagePath: string, htmlFile: string, pageDataFile: string) => ({
  path: pagePath,
  htmlFile,
  pageDataFile,
})

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("merging goatly's output into Astro's", () => {
  const goatly = () =>
    tree({
      "index.html": "goatly home",
      "legacy/index.html": "goatly legacy",
      "about/index.html": "goatly about",
      "404.html": "goatly 404",
      "page-data/index/page-data.json": "{}",
      "page-data/legacy/page-data.json": "{}",
      "page-data/about/page-data.json": "{}",
      "page-data/404.html/page-data.json": "{}",
      "page-data/app-data.json": "{}",
      "assets/app-1.js": "app",
      "static/abc/photo.jpg": "jpg",
      "robots.txt": "goatly robots",
      ".vite/manifest.json": "{}",
    })
  const pages = [
    page("/", "index.html", "page-data/index/page-data.json"),
    page("/legacy/", "legacy/index.html", "page-data/legacy/page-data.json"),
    page("/about/", "about/index.html", "page-data/about/page-data.json"),
    page("/404.html", "404.html", "page-data/404.html/page-data.json"),
  ]

  it("copies goatly's pages and files next to Astro's", () => {
    const astroDir = tree({ "notes/a/index.html": "astro note", "_astro/client.js": "js" })
    const result = mergeOutput({ goatlyDir: goatly(), astroDir, pages, astroPages: ["notes/a/"] })
    expect(result.shadowed).toEqual([])
    expect(read(astroDir, "index.html")).toBe("goatly home")
    expect(read(astroDir, "legacy/index.html")).toBe("goatly legacy")
    expect(read(astroDir, "static/abc/photo.jpg")).toBe("jpg")
    expect(read(astroDir, "assets/app-1.js")).toBe("app")
    expect(read(astroDir, "notes/a/index.html")).toBe("astro note")
    // (Vite's build metadata is not part of the site)
    expect(list(astroDir)).not.toContain(".vite/manifest.json")
    expect(result.copied).toBe(12)
  })

  it("keeps Astro's files", () => {
    const astroDir = tree({ "robots.txt": "astro robots", "404.html": "astro 404" })
    const result = mergeOutput({ goatlyDir: goatly(), astroDir, pages, astroPages: [] })
    expect(read(astroDir, "robots.txt")).toBe("astro robots")
    expect(read(astroDir, "404.html")).toBe("astro 404")
    // (the other 10 of goatly's 12 files)
    expect(result.copied).toBe(10)
  })

  it("a page both built is Astro's: goatly's HTML and page-data are left out", () => {
    const astroDir = tree({ "about/index.html": "astro about" })
    const result = mergeOutput({ goatlyDir: goatly(), astroDir, pages, astroPages: ["about/"] })
    expect(result.shadowed).toEqual(["/about/"])
    expect(read(astroDir, "about/index.html")).toBe("astro about")
    // without it, goatly's browser runtime has no such page
    expect(list(astroDir)).not.toContain("page-data/about/page-data.json")
    expect(read(astroDir, "page-data/legacy/page-data.json")).toBe("{}")
  })

  it("finds the pages both built by their URLs, whatever files Astro writes for them", () => {
    // Astro lists its pages without the leading slash; with `build.format: "file"`, and for the
    // home page, also without a trailing one
    const shadowed = (astroPages: string[]) =>
      findShadowedPages(pages, astroPages).map((p) => p.path)
    expect(shadowed(["", "about/"])).toEqual(["/", "/about/"])
    expect(shadowed(["about"])).toEqual(["/about/"])
    expect(shadowed(["about/team/", "notes/a/"])).toEqual([])
  })
})
