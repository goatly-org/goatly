import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import zlib from "node:zlib"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { OpenError, type OpenErrorCode } from "../src/offline/errors"
import { loadCore, openOffline, type OpenOptions } from "../src/offline/open"
import {
  expectUnchanged,
  makeSite,
  makeStore,
  type MadeStore,
  scratch,
  snapshot,
} from "./offline-helpers"

const { fresh } = scratch("open")
const corePkg = path.resolve(import.meta.dirname, "../../little-gatsby")
const coreVersion = JSON.parse(fs.readFileSync(path.join(corePkg, "package.json"), "utf8")).version

const open = openOffline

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

afterAll(() => expectUnchanged(siteBefore, site.site))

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
      location: site.dir,
      readonly: true,
      writerVersion: "9.8.7",
      buildPersisted: true,
      unpersistedBytes: dataSize - inspection.fileEnd,
      notes: [],
      openedAt: expect.any(Number),
    })
    expect(source.unpersistedBytes).toBeGreaterThan(0)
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
    ["cache.tgz", () => zlib.gzipSync("x"), 'tar xzf "cache.tgz"'],
    ["cache.tar.gz", () => Buffer.alloc(0), 'tar xzf "cache.tar.gz"'],
    ["cache.tar", () => Buffer.alloc(10), 'tar xf "cache.tar"'],
    ["cache.zip", () => Buffer.from("PK\x05\x06"), 'unzip "cache.zip"'],
    ["renamed.bin", () => Buffer.from("PK\x03\x04"), 'unzip "renamed.bin"'],
  ])("ARCHIVE: refuses %s (unpack it first), writing nothing", async (name, bytes, command) => {
    const dir = fresh("archive")
    fs.mkdirSync(dir)
    const file = path.join(dir, name)
    fs.writeFileSync(file, bytes())
    const before = snapshot(dir)
    const error = await openError(file)
    expect(error.code).toBe("ARCHIVE")
    expect(error.message).toMatch(/^.+: an archive \(\w+\): .+: unpack it first \(e\.g\. /)
    expect(error.message).toContain(`(e.g. ${command}) and pass the folder`)
    expectUnchanged(before, dir)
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
      expect(error.message).toMatch(/^little-gatsby 0\.0\.1-old has no read-only inspection API/)
      expect(fs.existsSync(fake.loaded)).toBe(false)
    })

    it("NOT_A_STORE: load() throwing (a corrupt index or index log)", async () => {
      const fake = fakeCore(
        { readonly: true, formatVersion: 3, dataId: null },
        { load: 'throw new TypeError("bad")' },
      )
      const error = await openError(site.site, { core: fake.dir })
      expect(error.code).toBe("NOT_A_STORE")
      expect(error.message).toBe(
        `${site.dir}: the store could not be restored: a corrupt index or index log (bad)`,
      )
    })

    it("finds little-gatsby installed as gatsby (--core <site>, or the site's)", async () => {
      const fake = fakeCore({}, { as: "gatsby" })
      const noPeer = () => Promise.reject(new Error("no peer"))
      expect((await loadCore(fake.dir)).version).toBe("0.0.1-old")
      expect((await loadCore(undefined, [fake.dir], noPeer)).version).toBe("0.0.1-old")
    })
  })
})

describe("openOffline: a segmented store (the partitioned cache layout)", () => {
  it("opens the persisted state read-only without changing a byte", async () => {
    const made = await makeSite(fresh("segmented"), {
      nodes: 200,
      unpersisted: 30,
      tornLog: true,
      segmented: true,
    })
    // a run that wrote and did not persist: a segment the index does not list
    const { LogFileDataStore } = await import("../../little-gatsby/src/node/datastore/logfile")
    const run = new LogFileDataStore({ dir: made.dir, segmented: true })
    await run.load()
    run.setNode({ id: "orphan", parent: null, children: [], internal: { type: "U" } } as never)
    run.close()
    // (the run's load removed the torn index log file: written again)
    const log = fs.readdirSync(made.dir).find((f) => f.startsWith("index-log-000001-"))!
    fs.writeFileSync(path.join(made.dir, log.replace("000001", "000002")), "LGSEGD\x01")
    const before = snapshot(made.site)
    const names = fs.readdirSync(made.dir)
    const inputs = [made.site, made.cache, made.dir, path.join(made.dir, "index")]
    // (a segment file and an index log file name the store too)
    for (const prefix of ["segment-", "index-log-000001-"])
      inputs.push(
        path.join(
          made.dir,
          names.find((f) => f.startsWith(prefix))!,
        ),
      )
    for (const input of inputs) {
      const opened = await open(input)
      const { store, source } = opened
      const inspection = store.inspect()
      expect(inspection).toMatchObject({ readonly: true, segmented: true, dataId: null })
      expect(store.countNodes()).toBe(201)
      expect(store.getNodeType("late")).toBe("C")
      expect(store.getNodeType("u0")).toBeUndefined()
      expect(store.getNodeType("orphan")).toBeUndefined()
      expect([...store.iterateNodes()]).toHaveLength(201)
      const segmentFiles = fs.readdirSync(made.dir).filter((f) => f.startsWith("segment-"))
      const listed = new Set(inspection.segments.map((s) => `segment-${s.id}`))
      const unlisted = segmentFiles
        .filter((f) => !listed.has(f))
        .reduce((n, f) => n + fs.statSync(path.join(made.dir, f)).size, 0)
      const tails = inspection.segments.reduce((n, s) => n + s.size - s.length, 0)
      expect(tails).toBeGreaterThan(0)
      expect(unlisted).toBeGreaterThan(0)
      expect(source).toMatchObject({
        location: made.dir,
        writerVersion: "9.8.7",
        buildPersisted: true,
        unpersistedBytes: tails,
      })
      // (the unlisted segment and the torn log file: not read, said so)
      expect(source.notes).toEqual([
        `1 segment file(s) (${unlisted} bytes) the index does not list are not read: written by a run that did not persist, or compacted by a persist that did not finish removing them`,
        expect.stringMatching(
          /^1 index log file\(s\) of the snapshot are not read \(index-log-000002-\S+\): they follow one that is missing or unreadable/,
        ),
      ])
      const summary = opened.handlers.summary()
      expect(summary.logfile).toMatchObject({ segmented: true, segments: inspection.segments })
      const roles = summary.logfile!.files.map((f) => f.role)
      expect(roles.filter((r) => r === "segment")).toHaveLength(listed.size)
      expect(roles).toContain("stale-segment")
      expect(roles.filter((r) => r === "index-log")).toHaveLength(1)
      expect(roles).toContain("stale-index-log")
      // (a record's file and its offset in it: offsets are virtual)
      const record = inspection.record("n5")!
      const segment = inspection.segments.find((s) => `segment-${s.id}` === record.file)!
      expect(record.fileOffset).toBe(record.offset! - segment.base)
      opened.close()
    }
    expectUnchanged(before, made.site)
  })

  it("refuses a segmented store with a little-gatsby that reads one data file", async () => {
    const made = await makeStore(fresh("segmented-old"), { nodes: 5, segmented: true })
    // (an older little-gatsby: no segmented option, inspect() without it)
    const old = fresh("old-core")
    fs.mkdirSync(old)
    fs.writeFileSync(
      path.join(old, "package.json"),
      JSON.stringify({
        name: "little-gatsby",
        version: "0.0.1",
        type: "module",
        exports: { "./node": "./node.js", "./package.json": "./package.json" },
      }),
    )
    const real = pathToFileURL(path.join(corePkg, "dist", "node", "index.js")).href
    fs.writeFileSync(
      path.join(old, "node.js"),
      `import { LogFileDataStore as Real } from ${JSON.stringify(real)}
export class LogFileDataStore extends Real {
  constructor(options) { super({ ...options, segmented: false }) }
  inspect() { const { segmented, segments, ...rest } = super.inspect(); return rest }
}
`,
    )
    const before = snapshot(made.dir)
    const error = await openError(made.dir, { core: old })
    expect(error.code).toBe("FORMAT")
    expect(error.message).toMatch(/a segmented store .* reads only stores in one data file/)
    expectUnchanged(before, made.dir)
  })
})
