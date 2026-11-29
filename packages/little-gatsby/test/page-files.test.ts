import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { outputDirs } from "../src/node/build/output-dirs"
import { writePageFile } from "../src/node/build/page-files"
import { openBuildState } from "../src/node/build/state"
import {
  generateHtmlPath,
  generatePageDataPath,
  tooLongSegmentsInPath,
  truncatePath,
} from "../src/node/utils/paths"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-page-files-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))
let n = 0
const caseDir = () => path.join(tmp, `case-${n++}`)

describe("writePageFile", () => {
  it("creates a new page's directories and file", () => {
    const file = path.join(caseDir(), "posts", "a", "index.html")
    writePageFile(file, "<p>a</p>", false)
    expect(fs.readFileSync(file, "utf8")).toBe("<p>a</p>")
  })

  it("overwrites an existing file in place: longer, shorter, the same size and empty", () => {
    const file = path.join(caseDir(), "posts", "b", "index.html")
    writePageFile(file, "0123456789", false)
    const ino = fs.statSync(file).ino
    for (const content of ["0123456789abcdef", "xyz", "abc", "ü€😀 multi-byte", ""]) {
      writePageFile(file, content, true)
      expect(fs.readFileSync(file, "utf8")).toBe(content)
      expect(fs.statSync(file).size).toBe(Buffer.byteLength(content))
      // (the same file: not replaced, not truncated to zero first)
      expect(fs.statSync(file).ino).toBe(ino)
    }
  })

  it("creates the file when it is gone after all, and overwrites one that wasn't expected", () => {
    const dir = caseDir()
    const missing = path.join(dir, "page-data", "gone", "page-data.json")
    writePageFile(missing, "{}", true)
    expect(fs.readFileSync(missing, "utf8")).toBe("{}")
    const unexpected = path.join(dir, "page-data", "kept", "page-data.json")
    fs.mkdirSync(path.dirname(unexpected), { recursive: true })
    fs.writeFileSync(unexpected, "an older and longer file")
    writePageFile(unexpected, "new", false)
    expect(fs.readFileSync(unexpected, "utf8")).toBe("new")
  })

  it("overwrites a file it may write but not read, like a write that truncates", () => {
    const file = path.join(caseDir(), "write-only", "index.html")
    writePageFile(file, "an older and longer file", false)
    fs.chmodSync(file, 0o200)
    try {
      writePageFile(file, "new", true)
    } finally {
      fs.chmodSync(file, 0o644)
    }
    expect(fs.readFileSync(file, "utf8")).toBe("new")
  })

  it("leaves the directories of pages an earlier build wrote out of the directory pre-pass", () => {
    const dir = caseDir()
    const task = (slug: string, filesExist: boolean) => ({
      htmlFile: path.join(dir, slug, "index.html"),
      pageDataFile: path.join(dir, "page-data", slug, "page-data.json"),
      filesExist,
    })
    expect(outputDirs([task("new", false), task("built", true)]).sort()).toEqual(
      [path.join(dir, "new"), path.join(dir, "page-data", "new")].sort(),
    )
  })

  it("fails like a write when the path can't be written", () => {
    const dir = caseDir()
    fs.mkdirSync(path.join(dir, "a-directory"), { recursive: true })
    expect(() => writePageFile(path.join(dir, "a-directory"), "x", true)).toThrow()
    expect(() => writePageFile(path.join(dir, "a-directory"), "x", false)).toThrow()
  })
})

describe("output paths", () => {
  it("of pages with segments too long for a file name can be written once truncated", () => {
    const dir = caseDir()
    // too long on every file system: 300 UTF-16 code units (macOS, Windows), 600 bytes (others)
    const long = "ä".repeat(300)
    const pagePath = `/posts/${long}/x/`
    expect(tooLongSegmentsInPath(pagePath)).toEqual([long])
    expect(() => writePageFile(generatePageDataPath(dir, pagePath), "{}", false)).toThrow(
      // (Windows reports a too-long name as ERROR_FILENAME_EXCED_RANGE, which libuv maps to
      // ENAMETOOLONG, or as ERROR_INVALID_NAME / ERROR_PATH_NOT_FOUND, mapped to ENOENT)
      process.platform === "win32" ? /ENAMETOOLONG|ENOENT|EINVAL/ : /ENAMETOOLONG/,
    )
    const truncated = truncatePath(pagePath)
    expect(truncated).toMatch(/^\/posts\/ä{50}[0-9a-f]{32}\/x\/$/)
    expect(tooLongSegmentsInPath(truncated)).toEqual([])
    expect(truncatePath(truncated)).toBe(truncated)
    writePageFile(generatePageDataPath(dir, truncated), "{}", false)
    writePageFile(generateHtmlPath(dir, truncated), "<p></p>", false)
    expect(truncatePath("/a/b/")).toBe("/a/b/")
  })

  // what they were before plain page paths got a fast path (path.join every time)
  const htmlPathJoin = (dir: string, pagePath: string) => {
    let outputFileName = pagePath.replace(/^(\/|\\)/, "")
    if (path.extname(outputFileName) !== ".html")
      outputFileName = path.join(outputFileName, "index.html")
    return path.join(dir, outputFileName)
  }
  const pageDataPathJoin = (dir: string, pagePath: string) =>
    path.join(
      dir,
      "page-data",
      (pagePath === "/" ? "index" : pagePath).replace(/^\/|\/$/g, ""),
      "page-data.json",
    )

  it("reject a directory that isn't a string, like path.join", () => {
    for (const dir of [undefined, null, 1])
      for (const pagePath of ["/a/", "/"]) {
        expect(() => generateHtmlPath(dir as never, pagePath)).toThrow(TypeError)
        expect(() => generatePageDataPath(dir as never, pagePath)).toThrow(TypeError)
      }
  })

  it("are the same as with path.join for every kind of page path", () => {
    const pagePaths = [
      "/",
      "/a/",
      "/blog/post/",
      "/posts/post-1-some-title/",
      "/v1.2/",
      "/a.html/b/",
      "/foo.html/",
      "/foo.HTML/",
      "/404.html",
      "/404/",
      "/about",
      "/a//b/",
      "//",
      "/./",
      "/a/../b/",
      "/../escape/",
      "/.well-known/x/",
      "/a\\b/",
      "/ä ö/€/",
      "/%20/",
      "/a?b/",
      "/__proto__/",
      "relative/",
      "",
    ]
    const dirs = ["/site/public", "/site/public/", "/site/./public", "/site/x/../public", "/"]
    for (const dir of dirs)
      for (const pagePath of pagePaths) {
        expect([dir, pagePath, generateHtmlPath(dir, pagePath)]).toEqual([
          dir,
          pagePath,
          htmlPathJoin(dir, pagePath),
        ])
        expect([dir, pagePath, generatePageDataPath(dir, pagePath)]).toEqual([
          dir,
          pagePath,
          pageDataPathJoin(dir, pagePath),
        ])
      }
  })
})

describe("the pending HTML state (single layout)", () => {
  it("lists the previous pages and the new paths, and matches no page", () => {
    const dir = caseDir()
    fs.mkdirSync(dir, { recursive: true })
    const state = openBuildState(dir, "single")
    state.markHtmlPending(null, ["/a/", "/b/"])
    expect(state.readHtml()).toEqual({ ssrHash: "", pages: { "/a/": "", "/b/": "" } })
    state.writeHtml({ ssrHash: "s", pages: { "/a/": "da", '/"q"/': "dq" } })
    const previous = state.readHtml()!
    state.markHtmlPending(previous, ["/a/", '/"q"/', "/c/"])
    const pending = state.readHtml()!
    expect(pending.ssrHash).toBe("")
    expect(Object.keys(pending.pages).sort()).toEqual(['/"q"/', "/a/", "/c/"])
    expect(pending.pages["/c/"]).toBe("")
    // (no new paths; and a previous state without pages)
    state.markHtmlPending(previous, ["/a/"])
    expect(state.readHtml()).toEqual({ ssrHash: "", pages: previous.pages })
    state.markHtmlPending({ ssrHash: "s", pages: {} }, ["/x/"])
    expect(state.readHtml()).toEqual({ ssrHash: "", pages: { "/x/": "" } })
    // (a state file that was read, but whose pages are no map)
    for (const pages of [[], true, null, "/a/"])
      for (const paths of [[], ["/x/"]]) {
        state.markHtmlPending({ ssrHash: "s", pages } as never, paths)
        expect(state.readHtml()).toEqual({
          ssrHash: "",
          pages: Object.fromEntries(paths.map((p) => [p, ""])),
        })
      }
  })
})
