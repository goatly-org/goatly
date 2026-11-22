import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { OpenError, type OpenErrorCode } from "../src/offline/errors"
import { closeAllOffline, openOffline, type OpenOptions } from "../src/offline/open"
import { TEMP_PREFIX } from "../src/offline/temp"
import {
  expectUnchanged,
  makeSite,
  makeStore,
  type MadeStore,
  membersOf,
  packTar,
  packTgz,
  packZip,
  snapshot,
  tempRoot,
  testNode,
} from "./offline-helpers"

const root = tempRoot("open")
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => path.join(root, `${name}-${++n}`)
/** temp dirs of the tests (to see them removed) */
const tmpDir = path.join(root, "tmp")
fs.mkdirSync(tmpDir)
const tempDirs = () => fs.readdirSync(tmpDir).filter((f) => f.startsWith(TEMP_PREFIX))
const corePkg = path.resolve(import.meta.dirname, "../../little-gatsby")
const coreVersion = JSON.parse(fs.readFileSync(path.join(corePkg, "package.json"), "utf8")).version

const open = (input: string, options: OpenOptions = {}) =>
  openOffline(input, { tmpDir, warn: () => {}, ...options })

async function openError(input: string, options: OpenOptions = {}): Promise<OpenError> {
  const error = await open(input, options).then(
    (o) => {
      o.close()
      return null
    },
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(OpenError)
  return error as OpenError
}

async function expectRefused(input: string, code: OpenErrorCode, message: RegExp | string) {
  const before = snapshot(input)
  const error = await openError(input)
  expect(error.code).toBe(code)
  if (typeof message === "string") expect(error.message).toBe(message)
  else expect(error.message).toMatch(message)
  expectUnchanged(before, input)
  expect(tempDirs()).toEqual([])
  return error
}

/** a copy of a made store directory, to break */
function copyStore(made: MadeStore) {
  const dir = fresh("broken")
  fs.cpSync(made.dir, dir, { recursive: true })
  return dir
}

let site: MadeStore & { site: string; cache: string }
let siteBefore: ReturnType<typeof snapshot>

beforeAll(async () => {
  site = await makeSite(fresh("site"), {
    nodes: 3000,
    unpersisted: 50,
    tornLog: true,
    leftovers: true,
  })
  siteBefore = snapshot(site.site)
})

afterAll(() => {
  expectUnchanged(siteBefore, site.site)
  expect(tempDirs()).toEqual([])
})

describe("openOffline", () => {
  it("opens the persisted state read-only without changing a byte", async () => {
    const opened = await open(site.site)
    const { store, source } = opened
    // (the persisted nodes and the log frame's node; not the unpersisted ones)
    expect(store.countNodes()).toBe(3001)
    expect(store.getNodeType("late")).toBe("C")
    expect(store.getNodeType("u0")).toBeUndefined()
    const inspection = store.inspect()
    expect(inspection.readonly).toBe(true)
    expect(inspection.formatVersion).toBe(3)
    for (const id of site.ids) {
      const value = inspection.value(id) as { internal: { contentDigest: string } }
      expect(store.getNodeDigest(id)).toBe(value.internal.contentDigest)
    }
    expect([...store.iterateNodes()].length).toBe(3001)
    const node = testNode("x", "X") as Parameters<typeof store.setNode>[0]
    expect(() => store.setNode(node)).toThrow(/read-only/)
    expect(() => store.deleteNode(node)).toThrow(/read-only/)
    await store.persist()
    await store.ready()
    const dataSize = fs.statSync(path.join(site.dir, `data-${site.dataId}`)).size
    expect(source).toEqual({
      mode: "offline",
      input: site.site,
      archive: null,
      location: site.dir,
      readonly: true,
      writerVersion: "9.8.7",
      buildPersisted: true,
      unpersistedBytes: dataSize - inspection.fileEnd,
      notes: ["the index log ends with 7 bytes of an incompletely written entry (ignored)"],
      openedAt: expect.any(Number),
    })
    expect(source.unpersistedBytes).toBeGreaterThan(0)
    expect(opened.tempDir).toBeNull()
    expect(opened.coreVersion).toBe(coreVersion)
    expect(opened.facts.dataFiles.map((f) => f.name).sort()).toEqual(
      ["data-old-deadbeef", `data-${site.dataId}`].sort(),
    )
    opened.close()
    opened.close()
    expectUnchanged(siteBefore, site.site)
  })

  it("opens through the .cache, the store directory and its files", async () => {
    for (const input of [site.cache, site.dir, path.join(site.dir, "index")]) {
      const opened = await open(input)
      expect(opened.store.countNodes(), input).toBe(3001)
      expect(opened.source.location).toBe(site.dir)
      expect(opened.source.input).toBe(input)
      opened.close()
    }
    expectUnchanged(siteBefore, site.site)
  })

  it("reports an unknown writer and an unfinished build", async () => {
    const made = await makeStore(fresh("custom"), { nodes: 20, logFrame: false })
    const opened = await open(made.dir)
    expect(opened.source).toMatchObject({
      writerVersion: null,
      buildPersisted: null,
      unpersistedBytes: 0,
      notes: [],
    })
    opened.close()
    const unfinished = await makeSite(fresh("unfinished"), { nodes: 5, generation: false })
    const other = await open(unfinished.site)
    expect(other.source.buildPersisted).toBe(false)
    other.close()
  })

  it("opens an empty store (0 nodes)", async () => {
    const dir = fresh("empty")
    const made = await makeStore(dir, { nodes: 3, logFrame: false })
    const { LogFileDataStore } = await import("../../little-gatsby/src/node/datastore/logfile")
    const writer = new LogFileDataStore({ dir })
    await writer.load()
    for (const id of made.ids) writer.deleteNode(writer.getNode(id)!)
    await writer.persist()
    writer.close()
    const before = snapshot(dir)
    const opened = await open(dir)
    expect(opened.store.countNodes()).toBe(0)
    expect(opened.store.inspect().dataId).toBe(made.dataId)
    opened.close()
    expectUnchanged(before, dir)
  })

  it.each([
    [".tgz", () => packTgz(membersOf(site.site))],
    [".tar", () => packTar(membersOf(site.site, "site/"))],
    [".zip", () => packZip(membersOf(site.cache, ".cache/"))],
  ])("opens a %s archive from a temp copy and removes it on close", async (ext, pack) => {
    const file = `${fresh("archive")}${ext}`
    fs.writeFileSync(file, pack())
    const before = snapshot(file)
    const opened = await open(file)
    expect(opened.store.countNodes()).toBe(3001)
    expect(opened.tempDir).not.toBeNull()
    expect(path.dirname(opened.tempDir!)).toBe(tmpDir)
    expect(tempDirs()).toEqual([path.basename(opened.tempDir!)])
    expect(opened.source).toMatchObject({
      input: file,
      archive: file,
      writerVersion: "9.8.7",
      buildPersisted: true,
      unpersistedBytes: expect.any(Number),
    })
    expect(opened.source.unpersistedBytes).toBeGreaterThan(0)
    expect(opened.source.location.startsWith(opened.tempDir! + path.sep)).toBe(true)
    expect(opened.source.location.endsWith(path.join(".cache", "data", "logfile"))).toBe(true)
    expect(opened.source.notes[0]).toBe(
      "extracted 6 store files from the archive into a temporary directory",
    )
    // (the extracted store: nothing but store files)
    expect(fs.readdirSync(opened.source.location).sort()).toEqual(
      ["data-old-deadbeef", `data-${site.dataId}`, "index", "index-log"].sort(),
    )
    opened.close()
    expect(tempDirs()).toEqual([])
    expectUnchanged(before, file)
  })

  it("notes skipped links in an archive, and refuses archives without a logfile store", async () => {
    const file = `${fresh("links")}.tgz`
    fs.writeFileSync(
      file,
      packTgz([
        ...membersOf(site.dir, "s/"),
        { name: "s/lnk", type: "2", linkname: "/etc/passwd" },
      ]),
    )
    const opened = await open(file)
    expect(opened.source.notes[0]).toBe(
      "extracted 4 store files from the archive into a temporary directory (1 members skipped: links, devices or unsafe paths)",
    )
    opened.close()

    const none = `${fresh("none")}.zip`
    fs.writeFileSync(none, packZip([{ name: "readme.txt", data: "hi" }]))
    await expectRefused(none, "NOT_A_STORE", `${none}: the archive holds no logfile store`)
    const sqlite = `${fresh("sqlite")}.tgz`
    fs.writeFileSync(
      sqlite,
      packTgz([{ name: ".cache/data/nodes.sqlite", data: "SQLite format 3\0" }]),
    )
    const error = await expectRefused(sqlite, "SQLITE", /holds a SQLite node store/)
    expect(error.message).toContain("sqlite3 nodes.sqlite")
  })

  it("refuses an archive over the size cap and removes the temp dir", async () => {
    const file = `${fresh("cap")}.tgz`
    fs.writeFileSync(file, packTgz(membersOf(site.site)))
    const error = await openError(file, { maxExtractBytes: 10_000 })
    expect(error.code).toBe("ARCHIVE")
    expect(error.message).toMatch(/more than 10000 bytes/)
    expect(tempDirs()).toEqual([])
  })

  it("closeAllOffline closes every store and removes the temp dirs (also on exit)", async () => {
    const file = `${fresh("all")}.tgz`
    fs.writeFileSync(file, packTgz(membersOf(site.site)))
    const a = await open(file)
    const b = await open(site.dir)
    expect(tempDirs()).toHaveLength(1)
    expect(process.listeners("exit")).toContain(closeAllOffline)
    closeAllOffline()
    expect(tempDirs()).toEqual([])
    expect(() => a.store.inspect().value(site.ids[0]!)).toThrow()
    a.close()
    b.close()
  })

  describe("refusals (exit 2), the input unchanged", () => {
    it("FORMAT: an index of another format version, naming the writer", async () => {
      const dir = fresh("format")
      fs.cpSync(site.site, dir, { recursive: true })
      const index = path.join(dir, ".cache", "data", "logfile", "index")
      const bytes = fs.readFileSync(index)
      bytes.writeUInt32LE(2, 5)
      fs.writeFileSync(index, bytes)
      await expectRefused(
        dir,
        "FORMAT",
        `store format 2; this little-gatsby (${coreVersion}) reads format 3: inspect it with the little-gatsby version that wrote it (writer: 9.8.7) (--core <dir>)`,
      )
    })

    it("NO_DATA: the data file is missing", async () => {
      const dir = copyStore(site)
      fs.rmSync(path.join(dir, `data-${site.dataId}`))
      await expectRefused(
        dir,
        "NO_DATA",
        `${dir}: the data file the index names (data-${site.dataId}) is missing`,
      )
    })

    it("SHORT_DATA: the data file is shorter than the persisted length", async () => {
      const dir = copyStore(site)
      const data = path.join(dir, `data-${site.dataId}`)
      fs.truncateSync(data, 1000)
      await expectRefused(
        dir,
        "SHORT_DATA",
        new RegExp(`data-${site.dataId} holds 1000 bytes, the persisted state needs \\d+`),
      )
    })

    it("NOT_A_STORE: a corrupt index", async () => {
      const dir = copyStore(site)
      const index = path.join(dir, "index")
      const bytes = fs.readFileSync(index)
      bytes.fill(0xc1, 13)
      fs.writeFileSync(index, bytes)
      await expectRefused(dir, "NOT_A_STORE", `${dir}: the index file is corrupt`)
    })

    it("NOT_A_STORE: a store that was never persisted", async () => {
      const dir = copyStore(site)
      fs.rmSync(path.join(dir, "index"))
      await expectRefused(
        dir,
        "NOT_A_STORE",
        `${dir}: no index file: the store was never persisted (a first run that did not finish)`,
      )
    })

    it("NOT_FOUND, SQLITE and the plugin cache", async () => {
      expect((await openError(path.join(root, "missing"))).code).toBe("NOT_FOUND")
      const dir = fresh("sqlite")
      fs.mkdirSync(path.join(dir, ".cache", "data"), { recursive: true })
      fs.writeFileSync(path.join(dir, ".cache", "data", "nodes.sqlite"), "SQLite format 3\0")
      await expectRefused(dir, "SQLITE", /SQLite node store \(little-gatsby-datastore-sqlite\)/)
      await expectRefused(path.join(site.cache, "caches.sqlite"), "NOT_A_STORE", /plugin cache/)
    })
  })

  describe("core", () => {
    it("loads little-gatsby from --core", async () => {
      const opened = await open(site.dir, { core: corePkg })
      expect(opened.store.countNodes()).toBe(3001)
      expect(opened.coreVersion).toBe(coreVersion)
      opened.close()
    })

    it("NO_CORE: little-gatsby cannot be loaded from --core", async () => {
      const error = await openError(site.dir, { core: fresh("nothing") })
      expect(error.code).toBe("NO_CORE")
      expect(error.message).toMatch(/little-gatsby could not be found in/)
    })

    /** a little-gatsby with a LogFileDataStore whose inspect() returns `inspection` */
    function fakeCore(inspection: object) {
      const dir = fresh("fake-core")
      const pkg = path.join(dir, "node_modules", "little-gatsby")
      fs.mkdirSync(pkg, { recursive: true })
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({
          name: "little-gatsby",
          version: "0.0.1-old",
          type: "module",
          exports: { "./node": "./node.js", "./package.json": "./package.json" },
        }),
      )
      const loaded = path.join(dir, "loaded")
      fs.writeFileSync(
        path.join(pkg, "node.js"),
        `import fs from "node:fs"
export class LogFileDataStore {
  inspect() { return ${JSON.stringify(inspection)} }
  async load() { fs.writeFileSync(${JSON.stringify(loaded)}, "load"); return true }
  close() {}
}`,
      )
      return { dir, loaded }
    }

    it("NO_CORE: a little-gatsby that cannot open stores read-only is never asked to load", async () => {
      const fake = fakeCore({ readonly: false })
      const before = snapshot(site.dir)
      const error = await openError(site.dir, { core: fake.dir })
      expect(error.code).toBe("NO_CORE")
      expect(error.message).toBe(
        "little-gatsby 0.0.1-old cannot open a store read-only: install a little-gatsby with the inspection API (LogFileDataStore readonly)",
      )
      expect(fs.existsSync(fake.loaded)).toBe(false)
      expectUnchanged(before, site.dir)
    })

    it("FORMAT: a little-gatsby of another format version", async () => {
      const fake = fakeCore({ readonly: true, formatVersion: 4 })
      const error = await openError(site.site, { core: fake.dir })
      expect(error.code).toBe("FORMAT")
      expect(error.message).toBe(
        "store format 3; this little-gatsby (0.0.1-old) reads format 4: inspect it with the little-gatsby version that wrote it (writer: 9.8.7) (--core <dir>)",
      )
      expect(fs.existsSync(fake.loaded)).toBe(false)
    })
  })
})
