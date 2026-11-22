import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { OpenError, type OpenErrorCode } from "../src/offline/errors"
import { closeAllOffline, loadCore, openOffline, type OpenOptions } from "../src/offline/open"
import {
  expectUnchanged,
  makeSite,
  makeStore,
  type MadeStore,
  membersOf,
  packTar,
  packTgz,
  packZip,
  scratch,
  snapshot,
} from "./offline-helpers"

const { fresh, tmpDir, tempDirs } = scratch("open")
const corePkg = path.resolve(import.meta.dirname, "../../little-gatsby")
const coreVersion = JSON.parse(fs.readFileSync(path.join(corePkg, "package.json"), "utf8")).version

const open = (input: string, options: OpenOptions = {}) =>
  openOffline(input, { tmpDir, ...options })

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
    nodes: 300,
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
    expect(store.countNodes()).toBe(301)
    expect(store.getNodeType("late")).toBe("C")
    expect(store.getNodeType("u0")).toBeUndefined()
    const inspection = store.inspect()
    expect(inspection.readonly).toBe(true)
    expect(inspection.formatVersion).toBe(3)
    expect([...store.iterateNodes()].length).toBe(301)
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
      notes: [],
      openedAt: expect.any(Number),
    })
    expect(source.unpersistedBytes).toBeGreaterThan(0)
    expect(opened.tempDir).toBeNull()
    expect(opened.coreVersion).toBe(coreVersion)
    opened.close()
    opened.close()
    expectUnchanged(siteBefore, site.site)
  })

  it("opens through the .cache, the store directory and its files", async () => {
    for (const input of [site.cache, site.dir, path.join(site.dir, "index")]) {
      const opened = await open(input)
      expect(opened.store.countNodes(), input).toBe(301)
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
    expect(opened.store.countNodes()).toBe(301)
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
    const error = await expectRefused(sqlite, "SQLITE", /nodes\.sqlite in the archive/)
    expect(error.message).toContain("sqlite3 nodes.sqlite")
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

  it("closeAllOffline removes the temp dir of an archive being extracted (a signal)", async () => {
    const file = `${fresh("signal")}.tgz`
    fs.writeFileSync(file, packTgz(membersOf(site.site)))
    const opening = open(file)
    expect(tempDirs()).toHaveLength(1)
    closeAllOffline()
    expect(tempDirs()).toEqual([])
    expect(
      await opening.then(
        () => null,
        (e: unknown) => e,
      ),
    ).toBeInstanceOf(OpenError)
    expect(tempDirs()).toEqual([])
  })

  it("opens the newest of several stores in an archive, by the members' mtimes", async () => {
    const old = await makeStore(fresh("old"), { nodes: 10, logFrame: false })
    const now = Math.floor(Date.now() / 1000)
    const file = `${fresh("two")}.tar`
    // (the old store last: extracted last)
    fs.writeFileSync(
      file,
      packTar([
        ...membersOf(site.dir, "a-new/").map((m) => ({ ...m, mtime: now - 60 })),
        ...membersOf(old.dir, "z-old/").map((m) => ({ ...m, mtime: now - 3600 })),
      ]),
    )
    const opened = await open(file)
    expect(opened.store.countNodes()).toBe(301)
    const root = path.join(opened.tempDir!, "archive")
    expect(opened.source.location).toBe(path.join(root, "a-new"))
    expect(opened.source.notes[1]).toBe(
      `2 logfile stores found: opened the newest (${path.join(root, "a-new")}); the others: ${path.join(root, "z-old")}`,
    )
    opened.close()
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

    it("NOT_A_STORE: a store that cannot be restored (corrupt index, missing or short data)", async () => {
      const corrupt = copyStore(site)
      const bytes = fs.readFileSync(path.join(corrupt, "index"))
      bytes.fill(0xc1, 13)
      fs.writeFileSync(path.join(corrupt, "index"), bytes)
      const missing = copyStore(site)
      fs.rmSync(path.join(missing, `data-${site.dataId}`))
      const short = copyStore(site)
      fs.truncateSync(path.join(short, `data-${site.dataId}`), 1000)
      for (const dir of [corrupt, missing, short])
        await expectRefused(dir, "NOT_A_STORE", /the store could not be restored/)
      const error = await openError(short)
      expect(error.message).toContain(`data-${site.dataId} (1000 bytes)`)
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
  })

  describe("core", () => {
    it("loads little-gatsby from --core", async () => {
      const opened = await open(site.dir, { core: corePkg })
      expect(opened.store.countNodes()).toBe(301)
      expect(opened.coreVersion).toBe(coreVersion)
      opened.close()
    })

    it("NO_CORE: little-gatsby cannot be loaded from --core", async () => {
      const error = await openError(site.dir, { core: fresh("nothing") })
      expect(error.code).toBe("NO_CORE")
      expect(error.message).toMatch(/little-gatsby could not be found in/)
    })

    /**
     * a little-gatsby with a LogFileDataStore whose inspect() returns `inspection` (null: none),
     * installed as `as`, whose load() runs `load`
     */
    function fakeCore(
      inspection: object | null,
      { as = "little-gatsby", load = "return true" }: { as?: string; load?: string } = {},
    ) {
      const dir = fresh("fake-core")
      const pkg = path.join(dir, "node_modules", as)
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
  ${inspection ? `inspect() { return ${JSON.stringify(inspection)} }` : ""}
  async load() { fs.writeFileSync(${JSON.stringify(loaded)}, "load"); ${load} }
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

    it("NO_CORE: a little-gatsby without the inspection API is never asked to load", async () => {
      const fake = fakeCore(null)
      const error = await openError(site.dir, { core: fake.dir })
      expect(error.code).toBe("NO_CORE")
      expect(error.message).toBe(
        "little-gatsby 0.0.1-old has no read-only inspection API: install a little-gatsby with it (LogFileDataStore inspect, readonly)",
      )
      expect(fs.existsSync(fake.loaded)).toBe(false)
    })

    it("NOT_A_STORE: load() throwing (a corrupt index or index log), the temp dir removed", async () => {
      const fake = fakeCore(
        { readonly: true, formatVersion: 3, dataId: null },
        { load: 'throw new TypeError("Cannot read properties of null")' },
      )
      const error = await openError(site.dir, { core: fake.dir })
      expect(error.code).toBe("NOT_A_STORE")
      expect(error.message).toBe(
        `${site.dir}: the store could not be restored: a corrupt index or index log (Cannot read properties of null)`,
      )
      const file = `${fresh("throws")}.tgz`
      fs.writeFileSync(file, packTgz(membersOf(site.site)))
      expect((await openError(file, { core: fake.dir })).code).toBe("NOT_A_STORE")
      expect(tempDirs()).toEqual([])
    })

    /** a site whose `gatsby` is little-gatsby (the drop-in install) */
    function aliasSite() {
      const dir = fresh("alias-site")
      fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true })
      fs.symlinkSync(corePkg, path.join(dir, "node_modules", "gatsby"))
      fs.cpSync(site.cache, path.join(dir, ".cache"), { recursive: true })
      return dir
    }

    it("loads little-gatsby installed as gatsby from --core <site>", async () => {
      const dir = aliasSite()
      const opened = await open(dir, { core: dir })
      expect(opened.store.countNodes()).toBe(301)
      expect(opened.coreVersion).toBe(coreVersion)
      opened.close()
      // (a real gatsby is not little-gatsby)
      const fake = fakeCore({ readonly: true, formatVersion: 3 }, { as: "gatsby" })
      const pkg = path.join(fake.dir, "node_modules", "gatsby", "package.json")
      fs.writeFileSync(pkg, fs.readFileSync(pkg, "utf8").replace('"little-gatsby"', '"gatsby"'))
      const error = await openError(site.dir, { core: fake.dir })
      expect(error.code).toBe("NO_CORE")
      expect(error.message).toBe(
        `little-gatsby could not be found in ${fake.dir} (as little-gatsby, or as gatsby installed as little-gatsby)`,
      )
    })

    it("without its own peer: loads the site's little-gatsby (or gatsby), then the cwd's", async () => {
      const missing = () => Promise.reject(new Error("Cannot find package 'little-gatsby'"))
      const empty = fresh("empty-cwd")
      fs.mkdirSync(empty)
      const cwd = process.cwd()
      process.chdir(empty)
      try {
        const dir = aliasSite()
        const core = await loadCore(
          undefined,
          [path.join(dir, ".cache", "data", "logfile")],
          missing,
        )
        expect(core.version).toBe(coreVersion)
        expect(typeof core.LogFileDataStore.prototype.inspect).toBe("function")
        const error = await loadCore(undefined, [fresh("nowhere")], missing).then(
          () => null,
          (e: unknown) => e as OpenError,
        )
        expect(error).toBeInstanceOf(OpenError)
        expect(error!.code).toBe("NO_CORE")
        expect(error!.message).toMatch(
          /^little-gatsby could not be found next to little-gatsby-devtools or in .* \(as little-gatsby, or as gatsby installed as little-gatsby\): install little-gatsby .*, or pass --core <dir> \(Cannot find package 'little-gatsby'\)$/,
        )
        process.chdir(dir)
        expect((await loadCore(undefined, [], missing)).version).toBe(coreVersion)
      } finally {
        process.chdir(cwd)
      }
    })
  })
})
