import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Writable } from "node:stream"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import pkg from "../package.json" with { type: "json" }
import type { NodeRow, NodesPage, Summary, TypeRow } from "../src/protocol"
import type { CheckReport } from "../src/offline/check"
import { listenFailure } from "../src/offline/cli"
import { parsePath } from "../src/offline/queries"
import { TEMP_PREFIX } from "../src/offline/temp"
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
  makeStore,
  membersOf,
  packTgz,
  scratch,
  snapshot,
  testNode,
  type MadeStore,
  type Snapshot,
} from "./offline-helpers"

// The little-gatsby-devtools commands over a store saved on disk (with an unpersisted tail, a torn
// index-log tail and leftover files), as a site and as a .tgz: their human output, their --json
// output, exit codes, and inputs that are never changed (checked after every case).

const { root, fresh, tmpDir, tempDirs } = scratch("cli")

let site: Awaited<ReturnType<typeof makeSite>>
let tgz: string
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
  fs.writeFileSync(tgz, packTgz(membersOf(site.cache, ".cache/")))
  for (const input of [site.site, tgz]) watch(input)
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
  })

  it("prints the summary with --json", async () => {
    const summary = json<Summary>(await run(["stats", site.site, "--json"]))
    expect(summary).toMatchObject({
      store: "logfile",
      nodes: 301,
      logfile: { dir: site.dir, dataId: site.dataId },
    })
    // (a live store's fields: offline nothing is pending, and dirty would always read true)
    for (const live of ["pendingWrites", "changed", "dirty", "cache"])
      expect(summary.logfile, live).not.toHaveProperty(live)
    expect(summary.source).toEqual({
      mode: "offline",
      input: site.site,
      archive: null,
      location: site.dir,
      readonly: true,
      writerVersion: "9.8.7",
      buildPersisted: true,
      unpersistedBytes: expect.any(Number),
      notes: [],
      openedAt: expect.any(Number),
    })
    const source = summary.source as Extract<Summary["source"], { mode: "offline" }>
    const data = fs.statSync(path.join(site.dir, `data-${site.dataId}`)).size
    expect(source.unpersistedBytes).toBeGreaterThan(0)
    expect(summary.logfile!.fileEnd).toBe(data - source.unpersistedBytes!)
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

  it("walks a Map by entry: m[n][0] its key, m[n][1] its value", async () => {
    const dir = fresh("map")
    const writer = new LogFileDataStore({ dir })
    await writer.load()
    writer.setNode(
      testNode("v", "V", {
        m: new Map<string, unknown>([
          ["a", 1],
          ["b", { c: 2 }],
        ]),
      }),
    )
    await writer.persist()
    writer.close()
    watch(dir)
    const at = async (p: string) =>
      json<{ value: unknown }>(await run(["get", dir, "v", "--path", p, "--json"]))
    expect(await at("m[1][0]")).toMatchObject({ value: "b" })
    expect(await at("m[1][1].c")).toMatchObject({ value: 2 })
    expect((await run(["get", "--help"])).stdout).toContain(
      "a Map entry: m[n][0] (key), m[n][1] (value)",
    )
  })
})

describe("records that cannot be read", () => {
  it("get prints what the index says (exit 1), export writes a stub and goes on (exit 1)", async () => {
    const made = copyStore()
    const reader = new LogFileDataStore({ dir: made.dir, readonly: true })
    await reader.load()
    const short = reader.inspect().record("n150")!
    const huge = reader.inspect().record("n160")!
    reader.close()
    const file = path.join(made.dir, `data-${made.dataId}`)
    const data = fs.readFileSync(file)
    // (a value cut short; a record past the end of the file)
    data.writeUInt32LE(short.header!.dataLength - 7, short.offset!)
    data.writeUInt32LE(0x7fffffff, huge.offset!)
    fs.writeFileSync(file, data)
    watch(made.dir)

    const get = await run(["get", made.dir, "n150"])
    expect(get.code).toBe(1)
    expect(get.stdout).toMatch(/^id\s+n150\ntype\s+B\ndigest\s+digest-n150\nparent\s+n149\n/)
    expect(get.stdout).toMatch(/^record\s+offset [\d,]+, \d+ bytes$/m)
    expect(get.stderr).toMatch(
      /^error: the value of "n150" cannot be read: .+ \(check --decode lists every such node\)$/m,
    )
    const past = await run(["get", made.dir, "n160", "--json"])
    expect(past.code).toBe(1)
    expect(json(past)).toMatchObject({
      error: {
        code: "DECODE_FAILED",
        message: expect.stringContaining("past the persisted length"),
      },
      id: "n160",
      type: "B",
      parent: "n159",
      record: { offset: huge.offset },
    })
    expect(past.stderr).not.toMatch(/\n\s+at /)

    const exported = await run(["export", made.dir])
    expect(exported.code).toBe(1)
    const lines = exported.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string })
    expect(lines).toHaveLength(301)
    expect(lines.find((l) => l.id === "n150")).toEqual({
      id: "n150",
      internal: { type: "B" },
      $error: expect.stringMatching(/^the value cannot be read: /),
    })
    expect(lines.find((l) => l.id === "n160")).toMatchObject({ $error: expect.any(String) })
    expect(lines.find((l) => l.id === "n161")).toMatchObject({ i: 161, parent: "n160" })
    expect(exported.stderr).toMatch(/^error: n150: .+: written as a stub with "\$error"/m)
    expect(exported.stderr).toMatch(/^error: 2 nodes could not be read\n$/m)
    expect(exported.stderr).not.toMatch(/\n\s+at /)
  })
})

/** a pipe whose reader went away: writes fail with EPIPE (emitted as Node does, or thrown as Bun does) */
function gonePipe(thrown: boolean): Writable {
  const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" })
  const stream = new Writable({ write: (_chunk, _encoding, done) => done(epipe()) })
  if (thrown)
    stream.write = () => {
      throw epipe()
    }
  return stream
}

describe("a reader that goes away (EPIPE: | head)", () => {
  const commands = [
    ["get", "n51"],
    ["get", "n51", "--json"],
    ["nodes", "--all"],
    ["nodes", "--json"],
    ["export"],
    ["check", "--json"],
  ]
  it.each([false, true])(
    "stops writing and exits with the command's code (thrown: %s)",
    async (thrown) => {
      for (const [command, ...args] of commands) {
        const result = await cli([command!, site.site, ...args], {
          tmpDir,
          stdout: gonePipe(thrown),
        })
        expect(result.code, command).toBe(0)
        expect(result.stderr, command).not.toMatch(/EPIPE|Error|\n\s+at /)
      }
      // (an error event after main returned)
      await new Promise((resolve) => setTimeout(resolve, 10))
    },
  )

  it.runIf(built).each(hasBun ? (["Node", "Bun"] as const) : (["Node"] as const))(
    "exits cleanly when the bin's stdout closes (%s)",
    async (runtime) => {
      for (const args of [
        ["get", site.site, "n51"],
        ["export", site.site],
        ["nodes", site.site, "--all"],
      ]) {
        const [command, argv] = binCommand(args, runtime)
        const child = spawn(command, argv, {
          env: cliEnv(fresh("home")),
          stdio: ["ignore", "pipe", "pipe"],
        })
        // (closed before the bin writes anything)
        child.stdout.destroy()
        let stderr = ""
        child.stderr.on("data", (d) => (stderr += String(d)))
        const code = await new Promise((resolve) => child.on("close", resolve))
        expect(code, args[0]).toBe(0)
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

describe("check", () => {
  it("reports the files' warnings and exits with 0 (1 with --strict)", async () => {
    const result = await run(["check", site.site])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/^0 errors, 3 warnings\n/)
    expect(result.stdout).toMatch(
      /warning {2}LEFTOVER_FILES {2}2\n.*\n {2}data-old-deadbeef, index\.123\.tmp\n/,
    )
    expect(result.stdout).toMatch(/warning {2}UNPERSISTED_DATA {2}1\n/)
    expect(result.stdout).toMatch(/checked 301 nodes \(level 1; --decode reads every value\)/)
    expect((await run(["check", site.site, "--strict"])).code).toBe(1)

    const report = json<CheckReport>(await run(["check", site.site, "--decode", "--json"]))
    expect(report).toEqual({
      ok: true,
      level: 2,
      nodes: 301,
      errors: 0,
      warnings: 3,
      issues: [
        {
          code: "LEFTOVER_FILES",
          severity: "warning",
          message: expect.any(String),
          ids: ["data-old-deadbeef", "index.123.tmp"],
          count: 2,
        },
        expect.objectContaining({ code: "UNPERSISTED_DATA", severity: "warning", count: 1 }),
      ],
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
})

describe("archives", () => {
  it("reads a .tgz from a temporary copy (stats, get, check)", async () => {
    const summary = json<Summary>(await run(["stats", tgz, "--json"]))
    expect(summary.nodes).toBe(301)
    expect(summary.source).toMatchObject({ input: tgz, archive: tgz, writerVersion: "9.8.7" })
    const source = summary.source as Extract<Summary["source"], { mode: "offline" }>
    expect(source.location.startsWith(path.join(tmpDir, TEMP_PREFIX))).toBe(true)
    const node = json<{ value: { i: number } }>(await run(["get", tgz, "n51", "--json"]))
    expect(node.value.i).toBe(51)
    expect((await run(["check", tgz, "--decode"])).code).toBe(0)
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
})

describe("usage", () => {
  it("prints help and the version", async () => {
    const help = await run(["--help"])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("Usage: little-gatsby-devtools <command> <input> [flags]")
    for (const command of ["serve", "stats", "types", "nodes", "get", "export", "check", "mcp"])
      expect(help.stdout).toMatch(new RegExp(`^  ${command} `, "m"))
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
    expect(listenFailure(listen("EADDRINUSE", "listen EADDRINUSE :::9555"), 9555)).toBe(
      "port 9555 is in use (leave out --port for a free one)",
    )
    expect(listenFailure(listen("EACCES", "listen EACCES: permission denied"), 80)).toBe(
      "cannot listen on localhost:80: listen EACCES: permission denied",
    )
    expect(listenFailure(listen("EADDRINUSE", "listen EADDRINUSE"), undefined)).toBe(
      "cannot listen on localhost: listen EADDRINUSE",
    )
    const noPort = Object.assign(new Error("Unable to find a random port on localhost"), {
      name: "GetPortError",
    })
    expect(listenFailure(noPort, undefined)).toBe(
      "cannot listen on localhost: Unable to find a random port on localhost",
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
