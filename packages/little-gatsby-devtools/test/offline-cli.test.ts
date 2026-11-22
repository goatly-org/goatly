import fs from "node:fs"
import path from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import pkg from "../package.json" with { type: "json" }
import type { NodeRow, NodesPage, Summary, TypeRow } from "../src/protocol"
import type { CheckReport } from "../src/offline/check"
import { SQLITE_MESSAGE } from "../src/offline/errors"
import { isStoreFile } from "../src/offline/extract"
import { parseSize } from "../src/offline/cli"
import { jsonEquals, parsePath, QueryError } from "../src/offline/queries"
import { TEMP_PREFIX } from "../src/offline/temp"
import { built, cli, hasBun, runCli, type CliResult } from "./offline-cli-helpers"
import {
  expectUnchanged,
  listTree,
  makeSite,
  makeStore,
  membersOf,
  packTgz,
  packZip,
  snapshot,
  tempRoot,
  type MadeStore,
  type Snapshot,
} from "./offline-helpers"

// The little-gatsby-devtools commands over a store saved on disk (with an unpersisted tail, a torn
// index-log tail and leftover files), as a site, as a .tgz and as a .zip: their human output, their
// --json output, exit codes, and inputs that are never changed (checked after every case).

const root = tempRoot("cli")
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
/** where archives are extracted (empty after every case) */
const tmpDir = path.join(root, "tmp")
fs.mkdirSync(tmpDir)
const tempDirs = () => fs.readdirSync(tmpDir).filter((f) => f.startsWith(TEMP_PREFIX))
let n = 0
const fresh = (name: string) => path.join(root, `${name}-${++n}`)

let site: Awaited<ReturnType<typeof makeSite>>
let tgz: string
let zip: string
/** inputs and their snapshots, compared after every case */
const watched = new Map<string, Snapshot>()
const watch = (target: string) => watched.set(target, snapshot(target))

const run = (args: string[]) => cli(args, { tmpDir })
const json = <T>(result: CliResult): T => JSON.parse(result.stdout) as T

beforeAll(async () => {
  site = await makeSite(path.join(root, "site"), {
    nodes: 300,
    unpersisted: 20,
    tornLog: true,
    leftovers: true,
  })
  tgz = path.join(root, "cache.tgz")
  zip = path.join(root, "cache.zip")
  fs.writeFileSync(tgz, packTgz(membersOf(site.cache, ".cache/")))
  fs.writeFileSync(zip, packZip(membersOf(site.cache, ".cache/")))
  for (const input of [site.site, tgz, zip]) watch(input)
})

afterEach(() => {
  for (const [target, before] of watched) expectUnchanged(before, target)
  expect(tempDirs()).toEqual([])
})

/** a copy of the site's store, to break (watched) */
function copyStore(): MadeStore {
  const dir = fresh("store")
  fs.cpSync(site.dir, dir, { recursive: true })
  return { ...site, dir }
}

describe("stats", () => {
  it("prints where the store comes from, its counts, bytes and files", async () => {
    const result = await run(["stats", site.site])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`input            ${site.site}`)
    expect(result.stdout).toContain(`location         ${site.dir}`)
    expect(result.stdout).toMatch(/writer\s+little-gatsby 9\.8\.7/)
    expect(result.stdout).toMatch(/build persisted\s+yes/)
    expect(result.stdout).toMatch(/unpersisted\s+[\d,]+ bytes past the persisted length/)
    expect(result.stdout).toMatch(/nodes\s+301\n/)
    expect(result.stdout).toMatch(/types\s+3\n/)
    expect(result.stdout).toMatch(new RegExp(`data-${site.dataId}\\s+\\S+ \\S+\\s+data`))
    expect(result.stdout).toMatch(/data-old-deadbeef\s+\S+ B\s+stale-data/)
    expect(result.stdout).toMatch(/index\.123\.tmp\s+\S+ B\s+temp/)
    expect(result.stdout).toMatch(/note\s+the index log ends with 7 bytes/)
  })

  it("prints the summary with --json", async () => {
    const result = await run(["stats", site.site, "--json"])
    expect(result.code).toBe(0)
    const summary = json<Summary>(result)
    expect(summary).toEqual({
      stamp: { version: expect.any(Number), nodes: 301, dataId: site.dataId },
      store: "logfile",
      inspectable: true,
      nodes: 301,
      maxCounter: 1,
      types: [
        { type: "A", count: 150, typeIndex: expect.any(Number) },
        { type: "B", count: 150, typeIndex: expect.any(Number) },
        { type: "C", count: 1, typeIndex: expect.any(Number) },
      ],
      logfile: expect.objectContaining({ dir: site.dir, dataId: site.dataId, pendingWrites: 0 }),
      canListNodes: true,
      source: {
        mode: "offline",
        input: site.site,
        archive: null,
        location: site.dir,
        readonly: true,
        writerVersion: "9.8.7",
        buildPersisted: true,
        unpersistedBytes: expect.any(Number),
        notes: [expect.stringMatching(/index log ends with 7 bytes/)],
        openedAt: expect.any(Number),
      },
    })
    const source = summary.source as Extract<Summary["source"], { mode: "offline" }>
    expect(source.unpersistedBytes).toBeGreaterThan(0)
    const data = fs.statSync(path.join(site.dir, `data-${site.dataId}`)).size
    expect(summary.logfile!.fileEnd).toBe(data - source.unpersistedBytes!)
    const files = summary.logfile!.files.map((f) => [f.name, f.role])
    expect(files.toSorted((a, b) => (a[0]! < b[0]! ? -1 : 1))).toEqual(files)
    expect(files.toSorted()).toEqual(
      [
        [`data-${site.dataId}`, "data"],
        ["data-old-deadbeef", "stale-data"],
        ["index", "index"],
        ["index-log", "index-log"],
        ["index.123.tmp", "temp"],
      ].toSorted(),
    )
  })

  it("opens a .cache directory, a store directory and its index file", async () => {
    for (const input of [site.cache, site.dir, path.join(site.dir, "index")]) {
      const summary = json<Summary>(await run(["stats", input, "--json"]))
      expect(summary.nodes).toBe(301)
      expect(summary.source).toMatchObject({ input, location: site.dir })
    }
  })
})

describe("types", () => {
  it("lists the types by name or by count", async () => {
    const result = await run(["types", site.site])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(
      /^TYPE\s+COUNT\s+INDEX\nA\s+150\s+\d+\nB\s+150\s+\d+\nC\s+1\s+\d+\n$/,
    )
    const byCount = json<TypeRow[]>(await run(["types", site.site, "--sort", "count", "--json"]))
    expect(byCount.map((r) => [r.type, r.count])).toEqual([
      ["A", 150],
      ["B", 150],
      ["C", 1],
    ])
    expect((await run(["types", site.site, "--sort", "size"])).code).toBe(64)
  })
})

describe("nodes and search", () => {
  it("pages through the nodes of a type", async () => {
    const result = await run(["nodes", site.site, "--type", "A", "--offset", "2", "--limit", "5"])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/^ID\s+TYPE\s+PARENT\s+DIGEST\s+OFFSET\s+SIZE\n/)
    expect(result.stdout).toMatch(/^n5\s+A\s+–\s+digest-n5\s+[\d,]+\s+\d+$/m)
    expect(result.stdout).toMatch(/^n11\s+A\s+n10\s+digest-n11\s/m)
    expect(result.stdout).toMatch(/rows 3–7 of 150\n$/)

    const page = json<NodesPage>(
      await run(["nodes", site.site, "--type", "A", "--offset", "2", "--limit", "5", "--json"]),
    )
    expect(page).toEqual({
      stamp: expect.objectContaining({ nodes: 301 }),
      total: 150,
      offset: 2,
      limit: 5,
      rows: expect.any(Array),
    })
    expect(page.rows.map((r) => r.id)).toEqual(["n5", "n7", "n9", "n11", "n13"])
    expect(page.rows[3]).toEqual({
      id: "n11",
      type: "A",
      parent: "n10",
      digest: "digest-n11",
      offset: expect.any(Number),
      size: expect.any(Number),
      pending: false,
    })
  })

  it("lists every node with --all (NDJSON with --json)", async () => {
    const result = await run(["nodes", site.site, "--all", "--json"])
    expect(result.code).toBe(0)
    const rows = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as NodeRow)
    expect(rows).toHaveLength(301)
    expect(new Set(rows.map((r) => r.id))).toEqual(new Set(site.ids))
    expect(rows.some((r) => r.id.startsWith("u"))).toBe(false)
    const human = await run(["nodes", site.site, "--all", "--type", "B"])
    expect(human.stdout.match(/^n\d+\s+B\s/gm)).toHaveLength(150)
    expect(human.stdout.match(/^ID\s/gm)).toHaveLength(1)
    expect(human.stdout).toMatch(/\n150 rows\n$/)
  })

  it("searches ids, an exact match first", async () => {
    for (const args of [
      ["search", site.site, "n29", "--json"],
      ["nodes", site.site, "--search", "N29", "--json"],
    ]) {
      const page = json<NodesPage>(await run(args))
      expect(page.total).toBe(11)
      expect(new Set(page.rows.map((r) => r.id))).toEqual(
        new Set(["n29", ...Array.from({ length: 10 }, (_, i) => `n29${i}`)]),
      )
    }
    const exact = json<NodesPage>(await run(["search", site.site, "n290", "--json"]))
    expect(exact.rows.map((r) => r.id)).toEqual(["n290"])
    const result = await run(["search", site.site, "n29", "--limit", "2"])
    expect(result.stdout).toMatch(/^n29\s/m)
    expect(result.stdout).toMatch(/rows 1–2 of 11\n$/)
    expect((await run(["search", site.site, "zzz"])).stdout).toMatch(/no rows \(0 in all\)/)
  })

  it("checks its flags", async () => {
    const big = json<NodesPage>(await run(["nodes", site.site, "--limit", "600", "--json"]))
    expect(big.limit).toBe(500)
    expect(big.rows).toHaveLength(301)
    for (const args of [
      ["nodes", site.site, "--limit", "0"],
      ["nodes", site.site, "--offset", "-1"],
      ["nodes", site.site, "--limit", "ten"],
      ["search", site.site, "n1", "--search", "n2"],
      ["search", site.site],
    ])
      expect((await run(args)).code, args.join(" ")).toBe(64)
  })
})

describe("get", () => {
  it("prints a node's index entry, record and value", async () => {
    const result = await run(["get", site.site, "n51"])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/^id\s+n51$/m)
    expect(result.stdout).toMatch(/^type\s+A$/m)
    expect(result.stdout).toMatch(/^owner\s+test-plugin$/m)
    expect(result.stdout).toMatch(/^digest\s+digest-n51 \(index and contentDigest agree\)$/m)
    expect(result.stdout).toMatch(/^parent\s+n50 \(B\)$/m)
    expect(result.stdout).toMatch(/^children\s+0$/m)
    expect(result.stdout).toMatch(/^record\s+offset [\d,]+, \d+ bytes$/m)
    const value = JSON.parse(result.stdout.slice(result.stdout.indexOf("\n{")))
    expect(value).toMatchObject({ id: "n51", i: 51, body: "x", parent: "n50" })
    expect(result.stdout).toContain('\n  "i": 51,\n')
  })

  it("prints the GetResult with --json, a part with --path, the entry only with --meta", async () => {
    const result = json<Record<string, unknown>>(await run(["get", site.site, "n51", "--json"]))
    expect(result).toEqual({
      id: "n51",
      type: "A",
      owner: "test-plugin",
      digest: "digest-n51",
      contentDigest: "digest-n51",
      parent: { id: "n50", exists: true, type: "B" },
      children: [],
      childrenTotal: 0,
      record: {
        offset: expect.any(Number),
        size: expect.any(Number),
        typeIndex: expect.any(Number),
        header: expect.objectContaining({ idLength: 3, parentLength: 3, digestLength: 10 }),
        pending: false,
      },
      path: [],
      truncated: false,
      value: expect.objectContaining({ id: "n51", i: 51 }),
    })
    for (const p of ["deep.i", '["deep","i"]', "$.deep.i", 'deep["i"]']) {
      const part = json<{ value: unknown; path: unknown }>(
        await run(["get", site.site, "n5", "--path", p, "--json"]),
      )
      expect(part, p).toMatchObject({ value: 5, path: ["deep", "i"] })
    }
    const meta = json<Record<string, unknown>>(
      await run(["get", site.site, "n5", "--meta", "--json"]),
    )
    expect(meta).toMatchObject({ id: "n5", truncated: false })
    expect("value" in meta || "json" in meta).toBe(false)
    expect((await run(["get", site.site, "n5", "--meta"])).stdout).not.toContain("{")
  })

  it("cuts the value at --max-bytes", async () => {
    const result = await run(["get", site.site, "n51", "--max-bytes", "20", "--json"])
    expect(result.code).toBe(0)
    const cut = json<{ json: string; truncated: boolean }>(result)
    expect(cut.truncated).toBe(true)
    expect(Buffer.byteLength(cut.json)).toBeLessThanOrEqual(20)
    expect(result.stderr).toContain("[truncated at 20 bytes")
  })

  it("exits with 1 for a missing node or path, 64 for an invalid path", async () => {
    const missing = await run(["get", site.site, "u0", "--json"])
    expect(missing.code).toBe(1)
    expect(json(missing)).toEqual({
      error: { code: "NOT_FOUND", message: 'no node with the id "u0"' },
    })
    const noPath = await run(["get", site.site, "n5", "--path", "deep.nope"])
    expect(noPath.code).toBe(1)
    expect(noPath.stderr).toContain('no value at ["deep","nope"]')
    expect((await run(["get", site.site, "n5", "--path", "a[x"])).code).toBe(64)
  })
})

describe("find", () => {
  it("finds nodes by values", async () => {
    const result = json(await run(["find", site.site, "--where", "i=51", "--json"]))
    expect(result).toEqual({
      matches: [{ id: "n51", type: "A" }],
      scanned: 301,
      total: 301,
      complete: true,
    })
    const human = await run(["find", site.site, "--where", "deep.i=3", "--where", "v=2"])
    expect(human.code).toBe(0)
    expect(human.stdout).toMatch(/^ID\s+TYPE\nn3\s+A\nscanned 301 of 301, matched 1\n$/)
    const strings = json<{ matches: unknown[] }>(
      await run(["find", site.site, "--where", "internal.type=C", "--json"]),
    )
    expect(strings.matches).toEqual([{ id: "late", type: "C" }])
  })

  it("stops at --limit and --max-scan", async () => {
    const limited = json<{ matches: { id: string }[]; complete: boolean }>(
      await run([
        "find",
        site.site,
        "--type",
        "A",
        "--contains",
        "body~XXXX",
        "--limit",
        "3",
        "--json",
      ]),
    )
    expect(limited.matches.map((m) => m.id)).toEqual(["n11", "n13", "n15"])
    expect(limited.complete).toBe(false)
    const scan = await run([
      "find",
      site.site,
      "--where",
      "internal.owner=test-plugin",
      "--max-scan",
      "10",
    ])
    expect(scan.stdout).toMatch(/scanned 10 of 301, matched 10 \(stopped early/)
    for (const args of [
      ["find", site.site, "--where", "i"],
      ["find", site.site, "--contains", "body"],
      ["find", site.site, "--limit", "501"],
      ["find", site.site, "--where", "a[=1"],
    ])
      expect((await run(args)).code, args.join(" ")).toBe(64)
  })
})

describe("export", () => {
  it("writes every persisted node as a JSON line, in the store's order", async () => {
    const result = await run(["export", site.site])
    expect(result.code).toBe(0)
    const lines = result.stdout.trimEnd().split("\n")
    expect(lines).toHaveLength(301)
    const values = lines.map((line) => JSON.parse(line) as { id: string })
    const order = json<NodesPage>(await run(["nodes", site.site, "--limit", "500", "--json"]))
    expect(values.map((v) => v.id)).toEqual(order.rows.map((r) => r.id))
    expect(values.find((v) => v.id === "n51")).toMatchObject({ i: 51, parent: "n50" })
    const late = await run(["export", site.site, "--type", "C", "--json"])
    expect(
      late.stdout
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l).id),
    ).toEqual(["late"])
  })

  it("writes a new file with --out, never inside the input or the store", async () => {
    const out = fresh("export.ndjson")
    const result = await run(["export", site.site, "--out", out, "--type", "A"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain(`wrote 150 nodes to ${out}`)
    expect(fs.readFileSync(out, "utf8").trimEnd().split("\n")).toHaveLength(150)

    const exists = await run(["export", site.site, "--out", out, "--json"])
    expect(exists.code).toBe(2)
    expect(json(exists)).toEqual({
      error: { code: "EXPORT", message: `${out}: the file exists (--force overwrites it)` },
    })
    expect(fs.readFileSync(out, "utf8").trimEnd().split("\n")).toHaveLength(150)
    expect((await run(["export", site.site, "--out", out, "--force"])).code).toBe(0)
    expect(fs.readFileSync(out, "utf8").trimEnd().split("\n")).toHaveLength(301)

    for (const [input, target, message] of [
      [site.site, path.join(site.dir, "nodes.ndjson"), "inside the store's directory"],
      [site.site, path.join(site.site, "nodes.ndjson"), "inside the input"],
      [site.dir, path.join(site.dir, "x", "..", "nodes.ndjson"), "inside the store's directory"],
      [path.join(site.dir, "index"), path.join(site.dir, "index"), "inside the store's directory"],
    ] as const) {
      const refused = await run(["export", input, "--out", target, "--force"])
      expect(refused.code, target).toBe(2)
      expect(refused.stderr).toContain(message)
    }
    const link = fresh("link")
    fs.symlinkSync(site.dir, link)
    const viaLink = await run(["export", site.site, "--out", path.join(link, "nodes.ndjson")])
    expect(viaLink.code).toBe(2)
    expect(viaLink.stderr).toContain("inside the store's directory")
    const noDir = await run(["export", site.site, "--out", path.join(fresh("none"), "x.ndjson")])
    expect(noDir.code).toBe(2)
    expect((await run(["export", site.site, "--force"])).code).toBe(64)
  })

  it("writes a node over --max-node-bytes as a stub, with a warning", async () => {
    const result = await run(["export", site.site, "--type", "C", "--max-node-bytes", "10"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "late",
      internal: { type: "C" },
      $truncated: "the node's JSON is over 10 bytes",
    })
    expect(result.stderr).toMatch(/warning: late: the node's JSON is over 10 bytes/)
  })
})

describe("check", () => {
  it("reports the files' warnings and exits with 0 (1 with --strict)", async () => {
    const result = await run(["check", site.site])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/^0 errors, 4 warnings\n/)
    expect(result.stdout).toMatch(
      /warning {2}LEFTOVER_FILES {2}2\n.*\n {2}data-old-deadbeef, index\.123\.tmp\n/,
    )
    expect(result.stdout).toMatch(/warning {2}TORN_LOG {2}1\n/)
    expect(result.stdout).toMatch(/warning {2}UNPERSISTED_DATA {2}1\n/)
    expect(result.stdout).toMatch(/checked 301 nodes \(level 1; --decode reads every value\)/)
    expect((await run(["check", site.site, "--strict"])).code).toBe(1)

    const report = json<CheckReport>(await run(["check", site.site, "--decode", "--json"]))
    expect(report).toEqual({
      ok: true,
      level: 2,
      nodes: 301,
      errors: 0,
      warnings: 4,
      issues: [
        {
          code: "LEFTOVER_FILES",
          severity: "warning",
          message: expect.any(String),
          ids: ["data-old-deadbeef", "index.123.tmp"],
          count: 2,
        },
        expect.objectContaining({ code: "TORN_LOG", severity: "warning", count: 1 }),
        expect.objectContaining({ code: "UNPERSISTED_DATA", severity: "warning", count: 1 }),
      ],
      timings: { files: expect.any(Number), index: expect.any(Number), decode: expect.any(Number) },
    })
  })

  it("passes a clean store, with --decode and --strict", async () => {
    const clean = await makeStore(fresh("clean"), { nodes: 200 })
    watch(clean.dir)
    const result = await run(["check", clean.dir, "--decode", "--strict"])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/^ok\n\nchecked 201 nodes \(level 2\)/)
  })

  it("finds a missing parent (exit 1)", async () => {
    const made = copyStore()
    const writer = new LogFileDataStore({ dir: made.dir })
    await writer.load()
    writer.deleteNode(writer.getNode("n99")!)
    await writer.persist()
    writer.close()
    watch(made.dir)
    const result = await run(["check", made.dir, "--json"])
    expect(result.code).toBe(1)
    const report = json<CheckReport>(result)
    expect(report.ok).toBe(false)
    expect(report.issues[0]).toEqual({
      code: "MISSING_PARENT",
      severity: "error",
      message: "nodes name a parent that does not exist (first: n100 → n99)",
      ids: ["n100"],
      count: 1,
    })
    const human = await run(["check", made.dir])
    expect(human.stdout).toMatch(/^1 error, \d+ warnings\n\nerror {2}MISSING_PARENT {2}1\n/)
  })

  it("finds a value whose digest differs from the index with --decode", async () => {
    const made = copyStore()
    const reader = new LogFileDataStore({ dir: made.dir, readonly: true })
    await reader.load()
    const record = reader.inspect().record("n150")!
    reader.close()
    const file = path.join(made.dir, `data-${made.dataId}`)
    const data = fs.readFileSync(file)
    const bytes = data.subarray(record.offset!, record.offset! + record.size!)
    // (the value's contentDigest: the last copy in the record, after the header's)
    const at = bytes.lastIndexOf("digest-n150")
    expect(at).toBeGreaterThan(bytes.indexOf("digest-n150"))
    bytes.write("digest-x150", at)
    fs.writeFileSync(file, data)
    watch(made.dir)

    expect((await run(["check", made.dir])).code).toBe(0)
    const result = await run(["check", made.dir, "--decode", "--json"])
    expect(result.code).toBe(1)
    expect(json<CheckReport>(result).issues[0]).toMatchObject({
      code: "DIGEST_MISMATCH",
      severity: "error",
      ids: ["n150"],
      count: 1,
      message: expect.stringContaining("n150: digest-x150 ≠ digest-n150"),
    })
  })

  it("lists at most --max-issues ids per issue", async () => {
    const report = json<CheckReport>(await run(["check", site.site, "--max-issues", "1", "--json"]))
    expect(report.issues[0]).toMatchObject({
      code: "LEFTOVER_FILES",
      ids: ["data-old-deadbeef"],
      count: 2,
    })
  })
})

describe("archives", () => {
  it.each([
    ["tgz", () => tgz],
    ["zip", () => zip],
  ])("reads a .%s from a temporary copy (stats, get, check)", async (_, input) => {
    const archive = input()
    const summary = json<Summary>(await run(["stats", archive, "--json"]))
    expect(summary.nodes).toBe(301)
    expect(summary.source).toMatchObject({
      input: archive,
      archive,
      writerVersion: "9.8.7",
      buildPersisted: true,
    })
    const source = summary.source as Extract<Summary["source"], { mode: "offline" }>
    expect(source.location.startsWith(path.join(tmpDir, TEMP_PREFIX))).toBe(true)
    expect(source.notes.some((note) => /extracted 6 store files/.test(note))).toBe(true)
    const node = json<{ value: { i: number } }>(await run(["get", archive, "n51", "--json"]))
    expect(node.value.i).toBe(51)
    expect((await run(["check", archive, "--decode"])).code).toBe(0)
  })

  it("extracts an archive once (extract)", async () => {
    const dir = fresh("extracted")
    const result = await run(["extract", tgz, dir])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(
      new RegExp(
        `^extracted 6 files \\(.+\\) to ${dir}; inspect it with little-gatsby-devtools stats ${dir}\\n$`,
      ),
    )
    expect(result.stderr).toMatch(/^skipped \d+ members: \d+ not a store file\n$/)
    const summary = json<Summary>(await run(["stats", dir, "--json"]))
    expect(summary.nodes).toBe(301)
    expect(summary.source).toMatchObject({ archive: null, writerVersion: "9.8.7" })

    expect((await run(["extract", tgz, dir])).stderr).toContain("the directory is not empty")
    const empty = fresh("empty")
    fs.mkdirSync(empty)
    const exists = await run(["extract", zip, empty, "--json"])
    expect(exists.code).toBe(2)
    expect(json(exists)).toMatchObject({ error: { code: "ARCHIVE" } })
    const forced = await run(["extract", zip, empty, "--force", "--json"])
    expect(forced.code).toBe(0)
    const listing = json<{ dir: string; files: { name: string }[]; skipped: { reason: string }[] }>(
      forced,
    )
    expect(listing.dir).toBe(empty)
    // (the store's files and the cache's version and generation files)
    const storeFiles = listTree(site.site).filter((f) => !f.endsWith("/") && isStoreFile(f))
    expect(storeFiles).toHaveLength(6)
    expect(listing.files.map((f) => f.name).sort()).toEqual(storeFiles)
    expect(listing.skipped.every((s) => s.reason === "not a store file")).toBe(true)
    expect((await run(["extract", site.site, fresh("x")])).code).toBe(2)
    expect((await run(["extract", tgz, fresh("x"), "--max-extract-size", "1k"])).code).toBe(2)
  })
})

describe("inputs that cannot be opened (exit 2)", () => {
  it("refuses an index of another format version", async () => {
    const made = copyStore()
    const index = path.join(made.dir, "index")
    const bytes = fs.readFileSync(index)
    bytes.writeUInt32LE(2, 5)
    fs.writeFileSync(index, bytes)
    watch(made.dir)
    const result = await run(["stats", made.dir])
    expect(result.code).toBe(2)
    expect(result.stderr).toMatch(
      /^error: store format 2; this little-gatsby \(\S+\) reads format 3: inspect it with the little-gatsby version that wrote it/,
    )
    expect(json(await run(["stats", made.dir, "--json"]))).toMatchObject({
      error: { code: "FORMAT" },
    })
  })

  it("refuses a missing data file, a SQLite store, a missing input", async () => {
    const made = copyStore()
    fs.rmSync(path.join(made.dir, `data-${made.dataId}`))
    watch(made.dir)
    const noData = await run(["get", made.dir, "n1", "--json"])
    expect(noData.code).toBe(2)
    expect(json(noData)).toMatchObject({ error: { code: "NO_DATA" } })

    const sqlite = fresh("sqlite-site")
    fs.mkdirSync(path.join(sqlite, ".cache", "data"), { recursive: true })
    fs.writeFileSync(path.join(sqlite, ".cache", "data", "nodes.sqlite"), "SQLite format 3\0")
    watch(sqlite)
    const refused = await run(["stats", sqlite])
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain(SQLITE_MESSAGE)

    const missing = await run(["types", fresh("nothing"), "--json"])
    expect(missing.code).toBe(2)
    expect(json(missing)).toMatchObject({ error: { code: "NOT_FOUND" } })
  })
})

describe("usage", () => {
  it("prints help and the version", async () => {
    const help = await run(["--help"])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("Usage: little-gatsby-devtools <command> <input> [flags]")
    for (const command of [
      "serve",
      "stats",
      "types",
      "nodes",
      "search",
      "get",
      "find",
      "export",
      "check",
      "extract",
      "mcp",
    ])
      expect(help.stdout).toMatch(new RegExp(`^  ${command} `, "m"))
    expect(help.stdout).not.toMatch(/lg-store/)
    const get = await run(["get", "--help"])
    expect(get.code).toBe(0)
    expect(get.stdout).toMatch(/^Usage: little-gatsby-devtools get <input> <id> \[flags\]/)
    expect(get.stdout).toContain("--path <path>")
    expect(get.stdout).toContain("--core <dir>")
    expect((await run(["help", "serve"])).stdout).toContain("--no-auth")
    expect((await run(["mcp", "-h"])).stdout).toContain("--no-open-tool")
    expect(await run(["--version"])).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: "" })
  })

  it("exits with 64 for usage errors", async () => {
    const none = await run([])
    expect(none.code).toBe(64)
    expect(none.stderr).toContain("Usage: little-gatsby-devtools")
    for (const args of [
      ["frob", site.site],
      ["help", "frob"],
      ["stats"],
      ["stats", site.site, "extra"],
      ["stats", site.site, "--bogus"],
      ["stats", site.site, "--max-extract-size", "lots"],
      ["get", site.site, "n1", "--max-bytes", "0"],
      ["serve", site.site, "--host", "0.0.0.0"],
      ["serve", site.site, "--port", "70000"],
      ["serve", site.site, "--open", "--no-open"],
      ["extract", tgz],
      ["mcp", "--no-open-tool"],
      ["check", site.site, "--decode=yes"],
    ]) {
      const result = await run(args)
      expect(result.code, args.join(" ")).toBe(64)
      expect(result.stdout, args.join(" ")).toBe("")
      expect(result.stderr, args.join(" ")).toMatch(/^error: /)
    }
    const flagged = await run(["types", site.site, "--sort", "x", "--json"])
    expect(json(flagged)).toMatchObject({ error: { code: "USAGE" } })
  })
})

describe("argument parsers", () => {
  it("parses paths (parsePath)", () => {
    expect(parsePath("")).toEqual([])
    expect(parsePath("$")).toEqual([])
    expect(parsePath("a.b[0]")).toEqual(["a", "b", 0])
    expect(parsePath("$.a[12].c")).toEqual(["a", 12, "c"])
    expect(parsePath('a["x.y"][1]["z"]')).toEqual(["a", "x.y", 1, "z"])
    expect(parsePath("[0].a")).toEqual([0, "a"])
    expect(parsePath('["a", 0, "b c"]')).toEqual(["a", 0, "b c"])
    expect(parsePath("a.0")).toEqual(["a", "0"])
    for (const bad of ["a[", "a..b", "a[x]", 'a["x]', "[-1]", '["a", -1]', "a]"])
      expect(() => parsePath(bad), bad).toThrow(QueryError)
  })

  it("parses sizes (parseSize)", () => {
    expect(parseSize("4096")).toBe(4096)
    expect(parseSize("1k")).toBe(1024)
    expect(parseSize("1.5M")).toBe(1.5 * 1024 ** 2)
    expect(parseSize("8g")).toBe(8 * 1024 ** 3)
    expect(parseSize("2GiB")).toBe(2 * 1024 ** 3)
    expect(parseSize("lots")).toBeNull()
    expect(parseSize("-1")).toBeNull()
  })

  it("compares values with JSON values (jsonEquals)", () => {
    expect(jsonEquals(5, 5)).toBe(true)
    expect(jsonEquals("5", 5)).toBe(false)
    expect(jsonEquals(12345678901234567890n, "12345678901234567890")).toBe(true)
    expect(jsonEquals(null, null)).toBe(true)
    expect(jsonEquals(undefined, null)).toBe(false)
    expect(jsonEquals({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true)
    expect(jsonEquals({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(jsonEquals(new Map([["a", 1]]), { a: 1 })).toBe(true)
    expect(jsonEquals(new Set([1, 2]), [1, 2])).toBe(true)
    expect(jsonEquals(new Date(0), "1970-01-01T00:00:00.000Z")).toBe(true)
    expect(jsonEquals([1, 2], [2, 1])).toBe(false)
  })
})

describe.runIf(built)("the bin", () => {
  it("runs the commands and exits with their codes", async () => {
    const home = fresh("home")
    const stats = await runCli(["stats", site.site, "--json"], { home })
    expect(stats.code).toBe(0)
    expect(JSON.parse(stats.stdout).nodes).toBe(301)
    expect((await runCli(["get", site.site, "u0"], { home })).code).toBe(1)
    expect((await runCli(["stats", fresh("nothing")], { home })).code).toBe(2)
    expect((await runCli(["stats"], { home })).code).toBe(64)
    const exported = await runCli(["export", tgz], { home })
    expect(exported.code).toBe(0)
    expect(exported.stdout.trimEnd().split("\n")).toHaveLength(301)
    expect(fs.readdirSync(path.join(home, "tmp"))).toEqual([])
  })
})

describe.runIf(built && hasBun)("CLI with Bun", () => {
  it("runs stats, get and check, also on a .tgz (Bun)", async () => {
    const home = fresh("bun-home")
    const options = { runtime: "Bun" as const, home }
    const stats = await runCli(["stats", site.site, "--json"], options)
    expect(stats.code).toBe(0)
    expect(JSON.parse(stats.stdout)).toMatchObject({ nodes: 301, source: { mode: "offline" } })
    const node = await runCli(["get", tgz, "n51", "--json"], options)
    expect(node.code).toBe(0)
    expect(JSON.parse(node.stdout).value).toMatchObject({ id: "n51", i: 51 })
    const check = await runCli(["check", tgz, "--decode", "--json"], options)
    expect(check.code).toBe(0)
    expect(JSON.parse(check.stdout)).toMatchObject({ ok: true, level: 2, nodes: 301 })
    expect((await runCli(["get", site.site, "u0"], options)).code).toBe(1)
    expect(fs.readdirSync(path.join(home, "tmp"))).toEqual([])
  })
})
