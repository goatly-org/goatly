import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { findShadowedPages, mergeOutput } from "../src/merge"

const MARKER = '{"hostPage":true}'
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
      "page-data/app-data.json": "{}",
      "assets/app-1.js": "app",
      "static/abc/photo.jpg": "jpg",
      "robots.txt": "goatly robots",
      ".vite/manifest.json": "{}",
    })
  const pagePaths = ["/", "/legacy/", "/about/", "/404.html"]

  it("copies goatly's pages and files next to Astro's", () => {
    const goatlyDir = goatly()
    const astroDir = tree({ "notes/a/index.html": "astro note", "_astro/client.js": "js" })
    const result = mergeOutput({
      goatlyDir,
      astroDir,
      pagePaths,
      astroPages: ["notes/a/"],
      hostPageData: MARKER,
    })
    expect(result.shadowed).toEqual([])
    expect(read(astroDir, "index.html")).toBe("goatly home")
    expect(read(astroDir, "legacy/index.html")).toBe("goatly legacy")
    expect(read(astroDir, "static/abc/photo.jpg")).toBe("jpg")
    expect(read(astroDir, "assets/app-1.js")).toBe("app")
    expect(read(astroDir, "notes/a/index.html")).toBe("astro note")
    // (Vite's build metadata is not part of the site)
    expect(list(astroDir)).not.toContain(".vite/manifest.json")
    expect(result.copied).toBe(11)
  })

  it("keeps Astro's files", () => {
    const astroDir = tree({ "robots.txt": "astro robots", "404.html": "astro 404" })
    const result = mergeOutput({
      goatlyDir: goatly(),
      astroDir,
      pagePaths,
      astroPages: ["404.html"],
      hostPageData: MARKER,
    })
    expect(read(astroDir, "robots.txt")).toBe("astro robots")
    expect(read(astroDir, "404.html")).toBe("astro 404")
    expect(result.kept).toBe(1)
    expect(result.shadowed).toEqual(["/404.html"])
  })

  it("a page both built is Astro's: goatly's HTML and page-data are left out", () => {
    const astroDir = tree({ "about/index.html": "astro about" })
    const result = mergeOutput({
      goatlyDir: goatly(),
      astroDir,
      pagePaths,
      astroPages: ["about/"],
      hostPageData: MARKER,
    })
    expect(result.shadowed).toEqual(["/about/"])
    expect(read(astroDir, "about/index.html")).toBe("astro about")
    // goatly's browser runtime finds the marker instead of the page's data
    expect(read(astroDir, "page-data/about/page-data.json")).toBe(MARKER)
    expect(read(astroDir, "page-data/legacy/page-data.json")).toBe("{}")
  })

  it("finds pages Astro built in its `file` format too", () => {
    const astroDir = tree({ "about.html": "astro about", "index.html": "astro home" })
    expect(findShadowedPages(pagePaths, astroDir)).toEqual(["/", "/about/"])
  })

  it("marks Astro's pages for goatly's browser runtime, not its endpoints", () => {
    const astroDir = tree({
      "index.html": "astro home",
      "notes/a/index.html": "astro note",
      "feed.json": "[]",
      "rss.xml": "<rss/>",
    })
    mergeOutput({
      goatlyDir: tree({ "legacy/index.html": "goatly", "page-data/legacy/page-data.json": "{}" }),
      astroDir,
      pagePaths: ["/legacy/"],
      astroPages: ["", "notes/a/", "feed.json", "rss.xml"],
      hostPageData: MARKER,
    })
    expect(list(astroDir).filter((file) => file.startsWith("page-data/"))).toEqual([
      "page-data/index/page-data.json",
      "page-data/legacy/page-data.json",
      "page-data/notes/a/page-data.json",
    ])
    expect(read(astroDir, "page-data/index/page-data.json")).toBe(MARKER)
    expect(read(astroDir, "page-data/notes/a/page-data.json")).toBe(MARKER)
    expect(read(astroDir, "page-data/legacy/page-data.json")).toBe("{}")
  })
})
