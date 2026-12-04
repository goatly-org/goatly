import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { outputDirs } from "../src/node/build/output-dirs"
import {
  createPageWriter,
  ioPoolSize,
  ioThreads,
  writePageFile,
  writePageFileAsync,
} from "../src/node/build/page-files"
import {
  generateHtmlPath,
  generatePageDataPath,
  tooLongSegmentsInPath,
  truncatePath,
} from "../src/node/utils/paths"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-page-files-"))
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

  it("writes content that comes in parts like their joined text", () => {
    const file = path.join(caseDir(), "posts", "parts", "index.html")
    const parts = ["<html>", "", "ü€😀 multi-byte ", "<p>a</p>", "</html>"]
    writePageFile(file, parts, false)
    expect(fs.readFileSync(file, "utf8")).toBe(parts.join(""))
    // in place: shorter, and no parts at all
    writePageFile(file, ["a", "b"], true)
    expect(fs.readFileSync(file, "utf8")).toBe("ab")
    writePageFile(file, [], true)
    expect(fs.readFileSync(file, "utf8")).toBe("")
    // more than the buffer a thread keeps at first (64 KB) and at most (8 MB): one byte per
    // character, three, and surrogate pairs – and small content again after each
    for (const large of [
      ["x".repeat(100_000), "y"],
      ["€".repeat(50_000), "😀".repeat(30_000), "z"],
      ["€".repeat(3_000_000), "end"],
      "ü".repeat(5_000_000),
    ]) {
      const text = typeof large === "string" ? large : large.join("")
      writePageFile(file, large, true)
      expect(fs.readFileSync(file, "utf8") === text).toBe(true)
      writePageFile(file, ["sm", "all €"], true)
      expect(fs.readFileSync(file, "utf8")).toBe("small €")
    }
    // (a part is encoded on its own – a lone surrogate as U+FFFD, like a string's: the parts of a
    // file are split between tags and JSON syntax, never inside a surrogate pair)
    writePageFile(file, ["a\ud83d", "\ude00b"], true)
    expect(fs.readFileSync(file, "utf8")).toBe("a\ufffd\ufffdb")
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

describe("writePageFileAsync", () => {
  it("writes like writePageFile: new files and their directories, existing ones in place", async () => {
    const file = path.join(caseDir(), "posts", "a", "index.html")
    await writePageFileAsync(file, "0123456789", false)
    expect(fs.readFileSync(file, "utf8")).toBe("0123456789")
    const ino = fs.statSync(file).ino
    for (const content of ["0123456789abcdef", "xyz", "ü€😀 multi-byte", ""]) {
      await writePageFileAsync(file, content, true)
      expect(fs.readFileSync(file, "utf8")).toBe(content)
      expect(fs.statSync(file).ino).toBe(ino)
    }
    // (expected to exist, but gone – and its directory, too)
    const gone = path.join(caseDir(), "posts", "b", "index.html")
    await writePageFileAsync(gone, "created", true)
    expect(fs.readFileSync(gone, "utf8")).toBe("created")
  })

  it("writes content that comes in parts like their joined text", async () => {
    const file = path.join(caseDir(), "posts", "parts", "index.html")
    const parts = ["<html>", "", "ü€😀 multi-byte ", "<p>a</p>", "</html>"]
    // (several at once: each has bytes of its own)
    const other = path.join(path.dirname(file), "other.html")
    await Promise.all([
      writePageFileAsync(file, parts, false),
      writePageFileAsync(other, ["€".repeat(100_000), "x"], false),
    ])
    expect(fs.readFileSync(file, "utf8")).toBe(parts.join(""))
    expect(fs.readFileSync(other, "utf8")).toBe("€".repeat(100_000) + "x")
    await writePageFileAsync(file, ["a", "b"], true)
    expect(fs.readFileSync(file, "utf8")).toBe("ab")
  })

  it("rejects when the file can't be written", async () => {
    const dir = caseDir()
    fs.mkdirSync(path.join(dir, "index.html"), { recursive: true })
    await expect(writePageFileAsync(path.join(dir, "index.html"), "x", false)).rejects.toThrow()
  })
})

describe("the writer of a thread's pages", () => {
  /** a disk on which a synchronous write takes `ms.sync` */
  const disk = (ms: { sync: number }) => {
    let t = 0
    const writes: string[] = []
    const writer = createPageWriter({
      now: () => t,
      writeSync: (file) => {
        t += ms.sync
        writes.push(`sync ${file}`)
      },
      writeAsync: async (file) => {
        writes.push(`async ${file}`)
      },
      poolSize: 64,
    })
    return { writer, writes, ms }
  }

  it("writes synchronously while the disk is fast", () => {
    const { writer, writes } = disk({ sync: 0.05 })
    for (let i = 0; i < 100; i++) expect(writer.write(`f${i}`, "", false)).toBeUndefined()
    expect(writer.overlapping).toBe(false)
    expect(writes).toHaveLength(100)
    expect(writes.every((write) => write.startsWith("sync"))).toBe(true)
  })

  it("lets writes overlap once they take a millisecond, and tries the disk again", async () => {
    const { writer, writes, ms } = disk({ sync: 3 })
    const sync = () => writes.filter((write) => write.startsWith("sync")).length
    // (3 writes of 3 ms: 8 can't take less than 1 ms on average any more)
    for (let i = 0; i < 3; i++) expect(writer.write(`f${i}`, "", false)).toBeUndefined()
    expect(writer.overlapping).toBe(true)
    const pending = writer.write("f3", "", false)
    expect(pending).toBeInstanceOf(Promise)
    await pending
    expect(writes.at(-1)).toBe("async f3")
    // the 512th file tries the disk: one synchronous write tells that it is still slow
    for (let i = 0; i < 510; i++) await writer.write(`g${i}`, "", false)
    expect(sync()).toBe(3)
    expect(writer.write("try", "", false)).toBeUndefined()
    expect(sync()).toBe(4)
    expect(writer.overlapping).toBe(true)
    // …the next try comes after twice as many files
    for (let i = 0; i < 1023; i++) await writer.write(`h${i}`, "", false)
    expect(sync()).toBe(4)
    expect(writer.write("try again", "", false)).toBeUndefined()
    expect(sync()).toBe(5)
    // …and finds a fast disk (the slow writes were a burst of writeback, say): after 8 fast
    // writes they are synchronous again
    ms.sync = 0.05
    for (let i = 0; i < 2047; i++) await writer.write(`k${i}`, "", false)
    for (let i = 0; i < 8; i++) expect(writer.write(`p${i}`, "", false)).toBeUndefined()
    expect(writer.overlapping).toBe(false)
    expect(writer.write("sync again", "", false)).toBeUndefined()
  })

  it("lets them overlap with the first write when that one takes long enough", () => {
    const slow: number[] = []
    let t = 0
    const writer = createPageWriter({
      now: () => t,
      writeSync: () => void (t += 27),
      writeAsync: async () => {},
      onSlow: (ms) => slow.push(ms),
    })
    expect(writer.write("first", "", false)).toBeUndefined()
    expect(writer.overlapping).toBe(true)
    expect(slow).toEqual([27])
    expect(writer.write("second", "", false)).toBeInstanceOf(Promise)
  })

  it("takes a few slow writes among fast ones for what they are", () => {
    const { writer, ms } = disk({ sync: 0.05 })
    for (let i = 0; i < 64; i++) {
      // (one in 8 takes 5 ms: the thread lost its CPU – 0.67 ms on average)
      ms.sync = i % 8 === 3 ? 5 : 0.05
      writer.write(`f${i}`, "", false)
    }
    expect(writer.overlapping).toBe(false)
  })

  it("limits the pages in flight by the thread pool, and can be told how to write (tests)", () => {
    expect(createPageWriter({ poolSize: 64 }).window).toBe(32)
    expect(createPageWriter({ poolSize: 128 }).window).toBe(32)
    expect(createPageWriter({ poolSize: 16 }).window).toBe(8)
    expect(createPageWriter({ poolSize: 1 }).window).toBe(2)
    expect(createPageWriter({ mode: "overlap" }).overlapping).toBe(true)
    const slow = createPageWriter({
      mode: "sync",
      now: (() => {
        let t = 0
        return () => (t += 50)
      })(),
      writeSync: () => {},
    })
    for (let i = 0; i < 32; i++) expect(slow.write(`f${i}`, "", false)).toBeUndefined()
    expect(slow.overlapping).toBe(false)
  })

  it("sizes the thread pool by the CPUs, unless it is set", () => {
    expect(ioThreads(1, {})).toBe(32)
    expect(ioThreads(4, {})).toBe(64)
    expect(ioThreads(6, {})).toBe(96)
    expect(ioThreads(64, {})).toBe(128)
    expect(ioThreads(4, { UV_THREADPOOL_SIZE: "8" })).toBeUndefined()
    expect(ioPoolSize({})).toBe(4)
    expect(ioPoolSize({ UV_THREADPOOL_SIZE: "64" })).toBe(64)
    expect(ioPoolSize({ UV_THREADPOOL_SIZE: "x" })).toBe(4)
  })
})
