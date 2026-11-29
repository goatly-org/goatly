import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import pkg from "../package.json" with { type: "json" }
import type { NodeRow, NodesPage, Summary, TypeRow } from "../src/protocol"
import { listenFailure } from "../src/offline/cli"
import { parsePath } from "../src/offline/queries"
import {
  binCommand,
  built,
  cli,
  cliEnv,
  hasBun,
  runCli,
  type CliResult,
} from "./offline-cli-helpers"
import {
  expectUnchanged,
  makeSite,
  scratch,
  snapshot,
  testNode,
  type MadeStore,
  type Snapshot,
} from "./offline-helpers"

// The little-gatsby-devtools commands over a store saved on disk (with an unpersisted tail, a torn
// index log file and leftover files): their human output, their --json output, exit codes, and
// inputs that are never changed (checked after every case).

const { root, fresh } = scratch("cli")

let site: Awaited<ReturnType<typeof makeSite>>
/** inputs and their snapshots, compared after every case */
const watched = new Map<string, Snapshot>()
const watch = (target: string) => watched.set(target, snapshot(target))

const run = cli
const json = <T>(result: CliResult): T => JSON.parse(result.stdout) as T

beforeAll(async () => {
  site = await makeSite(path.join(root, "site"), {
    nodes: 300,
    unpersisted: 20,
    tornLog: true,
    leftovers: true,
  })
  watch(site.site)
})

afterEach(() => {
  for (const [target, before] of watched) expectUnchanged(before, target)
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
    // a label and its value on one line (the column width follows the longest label)
    const field = (label: string, value: string) =>
      result.stdout
        .split("\n")
        .some((line) => line.trim().replace(/\s+/, " ") === `${label} ${value}`)
    expect(field("input", site.site)).toBe(true)
    expect(field("location", site.dir)).toBe(true)
    expect(result.stdout).toMatch(/writer\s+little-gatsby 9\.8\.7/)
    expect(result.stdout).toMatch(/saved by\s+a completed build/)
    expect(result.stdout).toMatch(/unpersisted\s+[\d,]+ bytes past the persisted length/)
    expect(result.stdout).toMatch(/nodes\s+301\n/)
    expect(result.stdout).toMatch(/types\s+3\n/)
    expect(result.stdout).toMatch(new RegExp(`${site.segment}\\s+\\S+ \\S+\\s+segment\n`))
    expect(result.stdout).toMatch(/segment-old-deadbeef\s+\S+ B\s+stale-segment/)
    expect(result.stdout).toMatch(/index\.123\.tmp\s+\S+ B\s+temp/)
    expect(result.stdout).toMatch(/\S\n$/)
  })

  it("prints the summary with --json", async () => {
    const summary = json<Summary>(await run(["stats", site.site, "--json"]))
    expect(summary).toMatchObject({
      store: "logfile",
      nodes: 301,
      logfile: { dir: site.dir },
    })
    // (a live store's fields: nothing is pending offline)
    for (const live of ["pendingWrites", "changed", "dirty", "cache"])
      expect(summary.logfile).not.toHaveProperty(live)
    expect(summary.source).toEqual({
      mode: "offline",
      input: site.site,
      location: site.dir,
      readonly: true,
      writerVersion: "9.8.7",
      buildPersisted: true,
      unpersistedBytes: expect.any(Number),
      // (the leftover segment, the torn index log file)
      notes: [
        expect.stringMatching(/^1 segment file\(s\) .* the index does not list are not read/),
        expect.stringMatching(/^1 index log file\(s\) of the snapshot are not read/),
      ],
      openedAt: expect.any(Number),
    })
    const source = summary.source as Extract<Summary["source"], { mode: "offline" }>
    const segment = summary.logfile!.segments[0]!
    expect(source.unpersistedBytes).toBeGreaterThan(0)
    expect(source.unpersistedBytes).toBe(segment.size - segment.length)
    // (the bytes of the listed segment file, its unpersisted tail included)
    expect(summary.logfile!.fileEnd).toBe(fs.statSync(path.join(site.dir, site.segment)).size)
  })
})

describe("a smaller store", () => {
  let seg: Awaited<ReturnType<typeof makeSite>>
  beforeAll(async () => {
    seg = await makeSite(path.join(root, "small"), {
      nodes: 120,
      unpersisted: 10,
      tornLog: true,
    })
    watch(seg.site)
  })

  it("prints its segments, counts, bytes and files", async () => {
    const result = await run(["stats", seg.site])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/unpersisted\s+[\d,]+ bytes past the persisted length/)
    expect(result.stdout).toMatch(/nodes\s+121\n/)
    expect(result.stdout).toMatch(/segment files\s+\S+ \S+ \([\d,]+ bytes\)/)
    expect(result.stdout).toMatch(/segments\s+1\n/)
    expect(result.stdout).toMatch(/segment-\S+\s+\S+ \S+\s+segment\n/)
    expect(result.stdout).toMatch(/index-log-000001-\S+\s+\S+ \S+\s+index-log\n/)
  })

  it("reads its nodes and their records", async () => {
    const nodes = json<NodesPage>(await run(["nodes", seg.site, "--type", "C", "--json"]))
    expect(nodes.rows).toMatchObject([{ id: "late", type: "C", pending: false }])
    expect(nodes.rows[0]!.offset).toEqual(expect.any(Number))
    const got = await run(["get", seg.site, "n3", "--path", "i"])
    expect(got.code).toBe(0)
    expect(got.stdout.trimEnd().split("\n").at(-1)).toBe("3")
    // (the virtual offset, and the segment file with the offset in it)
    expect(got.stdout).toMatch(/record\s+offset [\d,]+, [\d,]+ bytes \(segment-\S+ at [\d,]+\)\n/)
    const all = await run(["export", seg.site])
    expect(all.stdout.trimEnd().split("\n")).toHaveLength(121)
  })
})

describe("types", () => {
  it("lists the types", async () => {
    const result = await run(["types", site.site])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(
      /^TYPE\s+COUNT\s+INDEX\nA\s+150\s+\d+\nB\s+150\s+\d+\nC\s+1\s+\d+\n$/,
    )
    const rows = json<TypeRow[]>(await run(["types", site.site, "--json"]))
    expect(rows.map((r) => [r.type, r.count])).toEqual([
      ["A", 150],
      ["B", 150],
      ["C", 1],
    ])
  })
})

describe("nodes", () => {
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
    expect(page).toMatchObject({ total: 150, offset: 2, limit: 5 })
    expect(page.rows.map((r) => r.id)).toEqual(["n5", "n7", "n9", "n11", "n13"])
    const found = await run(["nodes", site.site, "--search", "n29", "--limit", "2"])
    expect(found.stdout).toMatch(/^n29\s/m)
    expect(found.stdout).toMatch(/rows 1–2 of 11\n$/)
    const none = await run(["nodes", site.site, "--search", "zzz"])
    expect(none.stdout).toMatch(/no rows \(0 in all\)/)
  })

  it("lists every node as NDJSON with --all", async () => {
    const result = await run(["nodes", site.site, "--all"])
    expect(result.code).toBe(0)
    const rows = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as NodeRow)
    expect(rows).toHaveLength(301)
    expect(new Set(rows.map((r) => r.id))).toEqual(new Set(site.ids))
    expect(rows.some((r) => r.id.startsWith("u"))).toBe(false)
    const typed = await run(["nodes", site.site, "--all", "--type", "B"])
    expect(typed.stdout.trimEnd().split("\n")).toHaveLength(150)
  })

  it("checks its flags", async () => {
    const big = json<NodesPage>(await run(["nodes", site.site, "--limit", "600", "--json"]))
    expect(big.limit).toBe(500)
    expect(big.rows).toHaveLength(301)
    for (const args of [
      ["nodes", site.site, "--limit", "0"],
      ["nodes", site.site, "--offset", "-1"],
      ["nodes", site.site, "--limit", "ten"],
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
    expect(result.stdout).toMatch(/^record\s+offset [\d,]+, \d+ bytes \(segment-\S+ at [\d,]+\)$/m)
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
        file: site.segment,
        fileOffset: expect.any(Number),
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

  it("walks a Map by entry: m[n][0] its key, m[n][1] its value (as --help says)", async () => {
    const dir = fresh("map")
    const writer = new LogFileDataStore({ dir })
    await writer.load()
    writer.setNode(testNode("v", "V", { m: new Map([["a", { c: 2 }]]) }))
    await writer.persist()
    writer.close()
    watch(dir)
    const value = await run(["get", dir, "v", "--path", "m[0][1].c", "--json"])
    expect(json(value)).toMatchObject({ value: 2 })
    expect((await run(["get", "--help"])).stdout).toContain("m[n][0] (key), m[n][1] (value)")
  })
})

describe("records that cannot be read", () => {
  it("get prints what the index says, export writes a stub and goes on (exit 1)", async () => {
    const made = copyStore()
    const reader = new LogFileDataStore({ dir: made.dir, readonly: true })
    await reader.load()
    const short = reader.inspect().record("n150")!
    const huge = reader.inspect().record("n160")!
    reader.close()
    const file = path.join(made.dir, made.segment)
    const data = fs.readFileSync(file)
    // (a value cut short; a record past the end of the file)
    data.writeUInt32LE(short.header!.dataLength - 7, short.fileOffset!)
    data.writeUInt32LE(0x7fffffff, huge.fileOffset!)
    fs.writeFileSync(file, data)
    watch(made.dir)

    const get = await run(["get", made.dir, "n150"])
    expect(get.code).toBe(1)
    expect(get.stdout).toMatch(/^id\s+n150\ntype\s+B\ndigest\s+digest-n150\nparent\s+n149\n/)
    expect(get.stderr).toMatch(/^error: the value of "n150" cannot be read: .+$/m)
    const getJson = await run(["get", made.dir, "n150", "--json"])
    expect(getJson.code).toBe(1)
    expect(json(getJson)).toMatchObject({ error: { code: "DECODE_FAILED" }, id: "n150", type: "B" })

    const exported = await run(["export", made.dir])
    expect(exported.code).toBe(1)
    const lines = exported.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(lines).toHaveLength(301)
    expect(lines.find((l) => l.id === "n150")).toEqual({
      id: "n150",
      internal: { type: "B" },
      $error: expect.stringMatching(/^the value cannot be read: /),
    })
    expect(exported.stderr).toMatch(/^error: 2 nodes could not be read\n$/m)
  })
})

describe("a reader that goes away (EPIPE: | head)", () => {
  it.runIf(built).each(hasBun ? (["Node", "Bun"] as const) : (["Node"] as const))(
    "the bin exits cleanly when its stdout closes (%s)",
    async (runtime) => {
      for (const args of [
        ["get", site.site, "n51"],
        ["export", site.site],
      ]) {
        const [command, argv] = binCommand(args, runtime)
        const child = spawn(command, argv, {
          env: cliEnv(fresh("home")),
          stdio: ["ignore", "pipe", "pipe"],
        })
        child.stdout.destroy()
        let stderr = ""
        child.stderr.on("data", (d) => (stderr += String(d)))
        expect(await new Promise((resolve) => child.on("close", resolve)), args[0]).toBe(0)
        expect(stderr, args[0]).not.toMatch(/EPIPE|Error|\n\s+at /)
      }
    },
  )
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

describe("inputs that cannot be opened", () => {
  it("exits with 2, the error as JSON with --json", async () => {
    const missing = fresh("nothing")
    const result = await run(["stats", missing])
    expect(result.code).toBe(2)
    expect(result.stderr).toBe(`error: ${missing}: no such file or directory\n`)
    const asJson = await run(["types", missing, "--json"])
    expect(asJson.code).toBe(2)
    expect(json(asJson)).toEqual({
      error: { code: "NOT_FOUND", message: `${missing}: no such file or directory` },
    })
  })

  it("exits with 2 for an archive: unpack it first", async () => {
    const dir = fresh("archive")
    fs.mkdirSync(dir)
    const tgz = path.join(dir, "cache.tgz")
    fs.writeFileSync(tgz, zlib.gzipSync("not unpacked"))
    watch(dir)
    for (const command of ["stats", "export"]) {
      const result = await run([command, tgz, "--json"])
      expect(result.code, command).toBe(2)
      expect(json(result)).toEqual({
        error: {
          code: "ARCHIVE",
          message: `${tgz}: an archive (gzip): the offline tools read a directory or store file: unpack it first (e.g. tar xzf "cache.tgz") and pass the folder`,
        },
      })
    }
  })
})

describe("usage", () => {
  it("prints help and the version", async () => {
    const help = await run(["--help"])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("Usage: little-gatsby-devtools <command> <input> [flags]")
    for (const command of ["serve", "stats", "types", "nodes", "get", "export"])
      expect(help.stdout).toMatch(new RegExp(`^  ${command} `, "m"))
    expect(help.stdout).not.toMatch(/\bcheck\b|\.tgz|archive of/)
    const get = await run(["get", "--help"])
    expect(get.code).toBe(0)
    expect(get.stdout).toMatch(/^Usage: little-gatsby-devtools get <input> <id> \[flags\]/)
    expect(get.stdout).toContain("--path <path>")
    expect(get.stdout).toContain("--core <dir>")
    expect(await run(["--version"])).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: "" })
  })

  it("exits with 64 for usage errors", async () => {
    const none = await run([])
    expect(none.code).toBe(64)
    expect(none.stderr).toContain("Usage: little-gatsby-devtools")
    for (const args of [
      ["frob", site.site],
      ["check", site.site],
      ["stats"],
      ["stats", site.site, "--bogus"],
      ["serve", site.site, "--open", "--no-open"],
    ]) {
      const result = await run(args)
      expect(result.code, args.join(" ")).toBe(64)
      expect(result.stdout, args.join(" ")).toBe("")
      expect(result.stderr, args.join(" ")).toMatch(/^error: /)
    }
    const flagged = await run(["types", site.site, "--bogus", "--json"])
    expect(json(flagged)).toMatchObject({ error: { code: "USAGE" } })
  })

  it("reports why serve cannot listen (listenFailure)", () => {
    const listen = (code: string, message: string) =>
      Object.assign(new Error(`[DF0052] Failed to listen: ${message}`), {
        code: "DF0052",
        cause: Object.assign(new Error(message), { code }),
      })
    expect(listenFailure(listen("EADDRINUSE", "listen EADDRINUSE"), 9555)).toBe(
      "port 9555 is in use (leave out --port for a free one)",
    )
    expect(listenFailure(listen("EACCES", "listen EACCES: permission denied"), 80)).toBe(
      "cannot listen on localhost:80: listen EACCES: permission denied",
    )
    expect(listenFailure(new Error("boom"), 9555)).toBeNull()
  })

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
      expect(() => parsePath(bad), bad).toThrow(/^BAD_INPUT: /)
  })
})

describe.runIf(built && hasBun)("CLI with Bun", () => {
  it("runs stats, get and export on a directory (Bun)", async () => {
    const home = fresh("bun-home")
    const options = { runtime: "Bun" as const, home }
    const stats = await runCli(["stats", site.site, "--json"], options)
    expect(stats.code).toBe(0)
    expect(JSON.parse(stats.stdout)).toMatchObject({ nodes: 301, source: { mode: "offline" } })
    const node = await runCli(["get", site.cache, "n51", "--json"], options)
    expect(node.code).toBe(0)
    expect(JSON.parse(node.stdout).value).toMatchObject({ id: "n51", i: 51 })
    const exported = await runCli(["export", site.dir, "--type", "C"], options)
    expect(exported.code).toBe(0)
    expect(JSON.parse(exported.stdout)).toMatchObject({ id: "late" })
    expect((await runCli(["get", site.site, "u0"], options)).code).toBe(1)
    expect(fs.readdirSync(path.join(home, "tmp"))).toEqual([])
  })
})
