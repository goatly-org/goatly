import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import pkg from "../package.json" with { type: "json" }
import { runMcp } from "../src/offline/mcp"
import { TEMP_PREFIX } from "../src/offline/temp"
import { binCommand, built, hasBun } from "./offline-cli-helpers"
import {
  expectUnchanged,
  makeSite,
  makeStore,
  membersOf,
  packTgz,
  snapshot,
  tempRoot,
  testNode,
  type Snapshot,
} from "./offline-helpers"

// `little-gatsby-devtools mcp` over stdio, driven by a minimal newline-delimited JSON-RPC client
// (the bin needs the built dist/cli.js: `pnpm build` in this package)

const root = tempRoot("mcp")
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => path.join(root, `${name}-${++n}`)
/** the TMPDIR of the servers (to see their temp dirs removed) */
const tmp = path.join(root, "tmp")
const home = path.join(root, "home")
fs.mkdirSync(tmp)
fs.mkdirSync(home)
const tempDirs = () => fs.readdirSync(tmp).filter((f) => f.startsWith(TEMP_PREFIX))

const TOOLS = ["check", "find", "node", "nodes", "open", "stats", "types"].map(
  (t) => `lg-datastore_${t}`,
)

type Runtime = "Node" | "Bun"

interface ToolResult {
  isError?: boolean
  content: { type: string; text: string }[]
}

/** a server process and a JSON-RPC client over its stdin and stdout */
function startMcp(args: string[], runtime: Runtime = "Node") {
  // (an empty working directory: nothing may be created there)
  const cwd = fresh("cwd")
  fs.mkdirSync(cwd)
  const [cmd, argv] = binCommand(["mcp", ...args], runtime)
  const child = spawn(cmd, argv, {
    cwd,
    env: {
      ...process.env,
      TMPDIR: tmp,
      HOME: home,
      DEVFRAME_INSTANCES_DIR: path.join(home, "instances"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const lines: string[] = []
  const nonJson: string[] = []
  let stderr = ""
  let buffer = ""
  const pending = new Map<number, (message: any) => void>()
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk
    for (let i; (i = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      lines.push(line)
      let message: any
      try {
        message = JSON.parse(line)
      } catch {
        nonJson.push(line)
        continue
      }
      if (message?.jsonrpc !== "2.0") nonJson.push(line)
      pending.get(message?.id)?.(message)
    }
  })
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk: string) => (stderr += chunk))
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  )
  let id = 0

  async function request(method: string, params?: unknown): Promise<any> {
    const message = { jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) }
    const reply = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no reply to ${method} (stderr: ${stderr})`)),
        30_000,
      )
      pending.set(message.id, (m) => {
        clearTimeout(timer)
        pending.delete(message.id)
        resolve(m)
      })
    })
    child.stdin.write(`${JSON.stringify(message)}\n`)
    return reply
  }

  return {
    child,
    cwd,
    lines,
    nonJson,
    stderr: () => stderr,
    exited,
    request,
    async initialize() {
      const reply = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "offline-mcp-test", version: "0" },
      })
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      )
      return reply
    },
    async call(name: string, args: unknown = {}): Promise<ToolResult> {
      const reply = await request("tools/call", { name: `lg-datastore_${name}`, arguments: args })
      expect(reply.error, JSON.stringify(reply.error)).toBeUndefined()
      return reply.result
    },
    /** a successful tool result, parsed */
    async json(name: string, args: unknown = {}): Promise<any> {
      const result = await this.call(name, args)
      expect(result.isError, result.content[0]?.text).toBeFalsy()
      expect(result.content).toHaveLength(1)
      return JSON.parse(result.content[0]!.text)
    },
    /** the text of an error result */
    async error(name: string, args: unknown = {}): Promise<string> {
      const result = await this.call(name, args)
      expect(result.isError).toBe(true)
      return result.content[0]!.text
    },
    /** closes stdin and waits for the exit */
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
      const result = await exited
      clearTimeout(timer)
      return result
    },
  }
}

type Mcp = ReturnType<typeof startMcp>

/** stdout held JSON-RPC lines only; the server exited 0 on stdin close and left nothing behind */
async function expectCleanExit(mcp: Mcp) {
  const { code, signal } = await mcp.close()
  expect({ code, signal }, mcp.stderr()).toEqual({ code: 0, signal: null })
  expect(mcp.nonJson).toEqual([])
  expect(mcp.lines.length).toBeGreaterThan(0)
  expect(tempDirs()).toEqual([])
  // (no .devframe or node_modules/.lg-datastore in the working directory)
  expect(fs.readdirSync(mcp.cwd)).toEqual([])
}

const BIG = "é".repeat(5000)
const HUGE = "x".repeat(1_500_000)

/** a store with values to find and cut: big strings, nested objects, a Map, missing children */
async function makeValueStore(dir: string) {
  const ds = new LogFileDataStore({ dir })
  await ds.load()
  ds.setNode({
    ...testNode("big", "Blob", { body: BIG, meta: { tags: ["a", "b"], size: 1 } }),
    children: ["n0", "ghost"],
  })
  ds.setNode(testNode("huge", "Blob", { body: HUGE }))
  ds.setNode(
    testNode("mapped", "Blob", { lookup: new Map<unknown, unknown>([["k", { deep: [1, 2] }]]) }),
  )
  for (let i = 0; i < 30; i++) ds.setNode(testNode(`orphan${i}`, "Orphan", { i }, "ghost"))
  ds.setNode(testNode("n0", "B", { i: 0 }, "big"))
  await ds.persist()
  ds.close()
  return dir
}

describe.runIf(built)("MCP server of a saved store", () => {
  let site: Awaited<ReturnType<typeof makeSite>>
  let siteBefore: Snapshot
  let values: string
  let valuesBefore: Snapshot
  let mcp: Mcp

  beforeAll(async () => {
    site = await makeSite(fresh("site"), {
      nodes: 300,
      unpersisted: 20,
      tornLog: true,
      leftovers: true,
    })
    siteBefore = snapshot(site.site)
    values = await makeValueStore(fresh("values"))
    valuesBefore = snapshot(values)
    mcp = startMcp([site.site])
    await mcp.initialize()
  })

  afterAll(async () => {
    if (mcp.child.exitCode === null) mcp.child.kill("SIGKILL")
    expectUnchanged(siteBefore, site.site)
    expectUnchanged(valuesBefore, values)
  })

  it("introduces itself with its name, version and instructions", async () => {
    const other = startMcp([site.site])
    const reply = await other.initialize()
    expect(reply.result.serverInfo).toEqual({
      name: "little-gatsby-datastore",
      version: pkg.version,
    })
    expect(reply.result.instructions).toMatch(/^Read-only inspector of a little-gatsby logfile/)
    expect(reply.result.instructions).toContain("lg-datastore_stats")
    expect(reply.result.capabilities.tools).toBeDefined()
    await expectCleanExit(other)
  })

  it("lists exactly the read-only tools, with JSON Schema inputs", async () => {
    const { result } = await mcp.request("tools/list")
    const tools = result.tools as any[]
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS)
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false })
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    expect(byName["lg-datastore_node"].inputSchema.required).toEqual(["id"])
    expect(byName["lg-datastore_node"].inputSchema.properties.maxBytes).toMatchObject({
      minimum: 1024,
      maximum: 1024 * 1024,
    })
    expect(byName["lg-datastore_nodes"].inputSchema.properties.limit.maximum).toBe(200)
    expect(byName["lg-datastore_open"].inputSchema.required).toEqual(["path"])
  })

  it("stats: the summary and where the store comes from", async () => {
    const stats = await mcp.json("stats")
    expect(stats).toMatchObject({ store: "logfile", inspectable: true, nodes: 301 })
    expect(stats.types.map((t: any) => t.type)).toEqual(["A", "B", "C"])
    expect(stats.source).toMatchObject({
      mode: "offline",
      input: site.site,
      archive: null,
      location: site.dir,
      readonly: true,
      writerVersion: "9.8.7",
      buildPersisted: true,
    })
    expect(stats.source.unpersistedBytes).toBeGreaterThan(0)
    expect(stats.source.notes.join("\n")).toMatch(/incompletely written entry/)
    expect(stats.logfile.files.map((f: any) => f.role)).toContain("stale-data")
    expect(stats.logfile.filesTotal).toBeUndefined()
  })

  it("types", async () => {
    const result = await mcp.json("types")
    expect(result.input).toBe(site.site)
    expect(result.types).toEqual([
      { type: "A", count: 150, typeIndex: expect.any(Number) },
      { type: "B", count: 150, typeIndex: expect.any(Number) },
      { type: "C", count: 1, typeIndex: expect.any(Number) },
    ])
  })

  it("nodes: pages, filters and caps the limit at 200", async () => {
    const first = await mcp.json("nodes")
    expect(first).toMatchObject({ input: site.site, total: 301, offset: 0, limit: 50 })
    expect(first.rows).toHaveLength(50)
    expect(first.rows[0]).toMatchObject({ id: "n0", type: "B", pending: false })
    expect(first.rows[0].offset).toEqual(expect.any(Number))
    // (the unpersisted nodes are not there)
    const all = await mcp.json("nodes", { limit: 1000 })
    expect(all.limit).toBe(200)
    expect(all.rows).toHaveLength(200)
    const rest = await mcp.json("nodes", { offset: 200, limit: 200 })
    expect(rest.rows).toHaveLength(101)
    expect([...all.rows, ...rest.rows].some((r: any) => r.id.startsWith("u"))).toBe(false)
    const typed = await mcp.json("nodes", { type: "C" })
    expect(typed.rows.map((r: any) => r.id)).toEqual(["late"])
    const search = await mcp.json("nodes", { search: "n29", limit: 3 })
    expect(search.total).toBe(11)
    expect(search.rows.map((r: any) => r.id)).toEqual(["n29", "n290", "n291"])
    expect((await mcp.json("nodes", { limit: 0 })).rows).toHaveLength(1)
  })

  it("node: the value, a part of it by path, and found: false", async () => {
    const node = await mcp.json("node", { id: "n42" })
    expect(node).toMatchObject({
      input: site.site,
      found: true,
      id: "n42",
      type: "B",
      owner: "test-plugin",
      digest: "digest-n42",
      contentDigest: "digest-n42",
      parent: { id: "n41", exists: true, type: "A" },
      children: [],
      childrenTotal: 0,
      path: [],
      truncated: false,
    })
    expect(node.record.offset).toEqual(expect.any(Number))
    expect(node.value).toEqual({
      id: "n42",
      parent: "n41",
      children: [],
      internal: { type: "B", contentDigest: "digest-n42", owner: "test-plugin", counter: 1 },
      i: 42,
      body: "x".repeat(42),
    })
    expect(node.json).toBeUndefined()
    const part = await mcp.json("node", { id: "n42", path: ["internal", "type"] })
    expect(part).toMatchObject({ path: ["internal", "type"], value: "B", truncated: false })
    expect(await mcp.json("node", { id: "u0" })).toEqual({
      input: site.site,
      found: false,
      id: "u0",
    })
    expect(await mcp.error("node", { id: "n42", path: ["internal", "nope"] })).toMatch(
      /NOT_FOUND: no value at \["internal","nope"\]/,
    )
  })

  it("find: by value, bounded", async () => {
    const one = await mcp.json("find", { where: [{ path: ["i"], equals: 7 }] })
    expect(one).toEqual({
      input: site.site,
      matches: [{ id: "n7", type: "A" }],
      scanned: 301,
      total: 301,
      complete: true,
    })
    const deep = await mcp.json("find", { where: [{ path: ["deep"], equals: { i: 3 } }] })
    expect(deep.matches.map((m: any) => m.id)).toEqual(["n3"])
    const typed = await mcp.json("find", { type: "A", where: [{ path: ["v"], equals: 2 }] })
    expect(typed.matches.map((m: any) => m.id)).toEqual(["n1", "n3", "n5", "n7", "n9"])
    expect(typed).toMatchObject({ scanned: 150, total: 150, complete: true })
    const contains = await mcp.json("find", {
      where: [{ path: ["body"], contains: "X".repeat(48) }],
    })
    expect(contains.matches.map((m: any) => m.id).slice(0, 2)).toEqual(["n48", "n49"])
    const both = await mcp.json("find", {
      where: [
        { path: ["internal", "owner"], equals: "test-plugin" },
        { path: ["i"], equals: 12 },
      ],
    })
    expect(both.matches.map((m: any) => m.id)).toEqual(["n12"])
    const limited = await mcp.json("find", {
      where: [{ path: ["internal", "owner"], equals: "test-plugin" }],
      limit: 2,
    })
    expect(limited).toMatchObject({ scanned: 2, complete: false })
    expect(limited.matches).toHaveLength(2)
    const scan = await mcp.json("find", { where: [{ path: ["i"], equals: 250 }], maxScan: 100 })
    expect(scan).toMatchObject({ matches: [], scanned: 100, total: 301, complete: false })
    // (no where: every node; at most 100 matches)
    const many = await mcp.json("find", { limit: 500 })
    expect(many.matches).toHaveLength(100)
  })

  it("check: a healthy store with warnings", async () => {
    const report = await mcp.json("check")
    expect(report.input).toBe(site.site)
    expect(report.ok).toBe(true)
    expect(report.errors).toBe(0)
    expect(report.warnings).toBeGreaterThan(0)
    const decoded = await mcp.json("check", { decode: true })
    expect(decoded.ok).toBe(true)
    expect(decoded.level).not.toBe(report.level)
  })

  it("answers bad input with isError results", async () => {
    expect(await mcp.error("nodes", { limt: 2 })).toMatch(/BAD_INPUT: unknown argument "limt"/)
    expect(await mcp.error("nodes", { limit: "2" })).toMatch(/BAD_INPUT: limit must be an integer/)
    expect(await mcp.error("nodes", { offset: 1.5 })).toMatch(/BAD_INPUT/)
    expect(await mcp.error("node", {})).toMatch(/BAD_INPUT: id is required/)
    expect(await mcp.error("node", { id: 3 })).toMatch(/BAD_INPUT: id must be a string/)
    expect(await mcp.error("node", { id: "n1", path: "internal" })).toMatch(/BAD_INPUT: path/)
    expect(await mcp.error("node", { id: "n1", path: [-1] })).toMatch(/BAD_INPUT/)
    expect(await mcp.error("find", { where: { path: [] } })).toMatch(/BAD_INPUT: where/)
    expect(await mcp.error("find", { where: [{ equals: 1 }] })).toMatch(/where\[0\]\.path/)
    expect(await mcp.error("find", { where: [{ path: [], is: 1 }] })).toMatch(/unknown argument/)
    expect(await mcp.error("find", { where: [{ path: ["i"] }] })).toMatch(/equals or contains/)
    expect(await mcp.error("find", { limit: 1.5 })).toMatch(/BAD_INPUT: limit/)
    expect(await mcp.error("check", { decode: "yes" })).toMatch(/BAD_INPUT: decode/)
    expect(await mcp.error("stats", { x: 1 })).toMatch(/BAD_INPUT/)
    const unknown = await mcp.request("tools/call", { name: "lg-datastore_export", arguments: {} })
    expect(unknown.result?.isError ?? unknown.error).toBeTruthy()
    // (the server still answers)
    expect((await mcp.json("types")).types).toHaveLength(3)
  })

  it("bounds node values (maxBytes 1 KiB to 1 MiB) and the size of results", async () => {
    const other = startMcp([values])
    await other.initialize()
    const big = await other.json("node", { id: "big", path: ["body"] })
    expect(big).toMatchObject({ truncated: false, value: BIG })
    const cut = await other.json("node", { id: "big", maxBytes: 2048 })
    expect(cut.truncated).toBe(true)
    expect(cut.value).toBeUndefined()
    expect(cut.json.startsWith('{"id":"big"')).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(cut.json))).toBeLessThanOrEqual(2050)
    // (below the minimum: 1 KiB)
    const tiny = await other.json("node", { id: "big", maxBytes: 10 })
    expect(Buffer.byteLength(JSON.stringify(tiny.json))).toBeLessThanOrEqual(1026)
    expect(Buffer.byteLength(JSON.stringify(tiny.json))).toBeGreaterThan(900)
    // (above the maximum: 1 MiB)
    const huge = await other.call("node", { id: "huge", maxBytes: 100 * 1024 * 1024 })
    const text = huge.content[0]!.text
    expect(Buffer.byteLength(text)).toBeLessThan(1.1 * 1024 * 1024)
    const parsed = JSON.parse(text)
    expect(parsed.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(parsed.json))).toBeLessThanOrEqual(1024 * 1024 + 2)
    // (children: missing ones and wrong parents marked; a Map as an object)
    const withChildren = await other.json("node", { id: "big", path: ["meta"] })
    expect(withChildren.children).toEqual([
      { id: "n0", exists: true, type: "B", parentMatches: true },
      { id: "ghost", exists: false, type: null, parentMatches: false },
    ])
    expect(withChildren.value).toEqual({ tags: ["a", "b"], size: 1 })
    const mapped = await other.json("node", { id: "mapped", path: ["lookup", 0, 1, "deep"] })
    expect(mapped.value).toEqual([1, 2])
    const found = await other.json("find", {
      where: [{ path: ["lookup"], equals: { k: { deep: [1, 2] } } }],
    })
    expect(found.matches).toEqual([{ id: "mapped", type: "Blob" }])
    const tagged = await other.json("find", {
      where: [{ path: ["meta", "tags"], contains: '"b"' }],
    })
    expect(tagged.matches.map((m: any) => m.id)).toEqual(["big"])
    // (check: issues list at most 20 ids per code)
    const report = await other.json("check")
    expect(report.ok).toBe(false)
    const orphans = report.issues.find((i: any) => i.ids.includes("orphan0"))
    expect(orphans.severity).toBe("error")
    expect(orphans.count).toBe(30)
    expect(orphans.ids).toHaveLength(20)
    await expectCleanExit(other)
  })

  it("exits 0 when stdin closes, leaving the input and the working directory as they were", async () => {
    await expectCleanExit(mcp)
    expectUnchanged(siteBefore, site.site)
  })
})

describe.runIf(built)("MCP server: opening stores", () => {
  let site: Awaited<ReturnType<typeof makeSite>>
  let archive: string
  let crowded: string
  let before: Snapshot

  beforeAll(async () => {
    site = await makeSite(fresh("site"), { nodes: 40, unpersisted: 3 })
    archive = path.join(fresh("archives"), "cache.tgz")
    fs.mkdirSync(path.dirname(archive))
    fs.writeFileSync(archive, packTgz(membersOf(site.cache, ".cache/")))
    // (a store directory with more than 50 files)
    crowded = (await makeStore(fresh("crowded"), { nodes: 5, logFrame: false })).dir
    for (let i = 0; i < 61; i++) fs.writeFileSync(path.join(crowded, `data-old-${i}`), "")
    before = { ...snapshot(site.site), ...snapshot(path.dirname(archive)) }
  })

  afterAll(() => {
    expect({ ...snapshot(site.site), ...snapshot(path.dirname(archive)) }).toEqual(before)
  })

  it("starts without a store, opens an archive, switches stores and cleans up", async () => {
    const mcp = startMcp([])
    await mcp.initialize()
    expect(await mcp.error("stats")).toMatch(/NO_STORE: no store open: call lg-datastore_open/)
    expect(await mcp.error("node", { id: "n1" })).toMatch(/NO_STORE/)

    const opened = await mcp.json("open", { path: archive })
    expect(opened.nodes).toBe(41)
    expect(opened.source).toMatchObject({
      mode: "offline",
      input: archive,
      archive,
      writerVersion: "9.8.7",
      buildPersisted: true,
    })
    expect(opened.source.unpersistedBytes).toBeGreaterThan(0)
    expect(opened.source.location.startsWith(path.join(tmp, TEMP_PREFIX))).toBe(true)
    expect(tempDirs()).toHaveLength(1)
    expect((await mcp.json("node", { id: "n3", path: ["i"] })).value).toBe(3)

    // (a failed open keeps the store that is open)
    expect(await mcp.error("open", { path: path.join(root, "nope") })).toMatch(/NOT_FOUND/)
    const sqlite = path.join(fresh("sqlite"), "nodes.sqlite")
    fs.mkdirSync(path.dirname(sqlite))
    fs.writeFileSync(sqlite, "SQLite format 3\0")
    expect(await mcp.error("open", { path: sqlite })).toMatch(/SQLITE: .*logfile stores only/)
    expect(await mcp.error("open", {})).toMatch(/BAD_INPUT: path is required/)
    expect((await mcp.json("stats")).source.input).toBe(archive)
    expect(tempDirs()).toHaveLength(1)

    // (the previous store is closed and its temp dir removed; files are listed up to 50)
    const crowdedStats = await mcp.json("open", { path: crowded })
    expect(crowdedStats.source).toMatchObject({ input: crowded, archive: null, location: crowded })
    expect(crowdedStats.nodes).toBe(5)
    expect(crowdedStats.logfile.files).toHaveLength(50)
    expect(crowdedStats.logfile.filesTotal).toBe(fs.readdirSync(crowded).length)
    expect(crowdedStats.logfile.filesTotal).toBeGreaterThan(61)
    expect(tempDirs()).toEqual([])

    // (a relative path: from the server's working directory)
    fs.cpSync(site.cache, path.join(mcp.cwd, "copy"), { recursive: true })
    const relative = await mcp.json("open", { path: "copy" })
    expect(relative.source.input).toBe(path.join(mcp.cwd, "copy"))
    fs.rmSync(path.join(mcp.cwd, "copy"), { recursive: true })

    await mcp.json("open", { path: archive })
    expect(tempDirs()).toHaveLength(1)
    await expectCleanExit(mcp)
  })

  it("--no-open-tool: pinned to the input", async () => {
    const mcp = startMcp([site.cache, "--no-open-tool"])
    await mcp.initialize()
    const { result } = await mcp.request("tools/list")
    expect(result.tools.map((t: any) => t.name).sort()).toEqual(
      TOOLS.filter((t) => t !== "lg-datastore_open"),
    )
    const open = await mcp.request("tools/call", {
      name: "lg-datastore_open",
      arguments: { path: archive },
    })
    expect(open.result?.isError ?? open.error).toBeTruthy()
    expect((await mcp.json("stats")).source.input).toBe(site.cache)
    await expectCleanExit(mcp)
  })

  it("exits 2 when the input cannot be opened, and 64 when pinned to no input", async () => {
    const missing = startMcp([path.join(root, "nope")])
    expect((await missing.exited).code).toBe(2)
    expect(missing.stderr()).toMatch(/NOT_FOUND|does not exist/)
    expect(missing.lines).toEqual([])
    const pinned = startMcp(["--no-open-tool"])
    expect((await pinned.exited).code).toBe(64)
    expect(pinned.lines).toEqual([])
    expect(tempDirs()).toEqual([])
  })
})

describe("runMcp", () => {
  it("resolves with 64 when pinned to no input, and 2 when the input cannot be opened", async () => {
    const stderr: string[] = []
    const write = process.stderr.write
    process.stderr.write = ((chunk: string) => stderr.push(String(chunk)) > 0) as never
    try {
      expect(await runMcp(undefined, { openTool: false })).toBe(64)
      expect(await runMcp(path.join(root, "nope"), { openTool: true })).toBe(2)
    } finally {
      process.stderr.write = write
    }
    expect(stderr.join("")).toMatch(/--no-open-tool needs an <input>[^]*NOT_FOUND/)
    // (console is given back)
    expect(console.log).not.toBe(console.error)
  })
})

describe.runIf(built && hasBun)("MCP server with Bun", () => {
  it("serves a store and an archive with Bun", async () => {
    const site = await makeSite(fresh("site"), { nodes: 30, unpersisted: 2, tornLog: true })
    const archive = path.join(fresh("archives"), "cache.tgz")
    fs.mkdirSync(path.dirname(archive))
    fs.writeFileSync(archive, packTgz(membersOf(site.cache, ".cache/")))
    const before = { ...snapshot(site.site), ...snapshot(path.dirname(archive)) }
    const mcp = startMcp([site.site], "Bun")
    const init = await mcp.initialize()
    expect(init.result.serverInfo.name).toBe("little-gatsby-datastore")
    const { result } = await mcp.request("tools/list")
    expect(result.tools.map((t: any) => t.name).sort()).toEqual(TOOLS)
    expect((await mcp.json("stats")).nodes).toBe(31)
    expect((await mcp.json("node", { id: "n7", path: ["i"] })).value).toBe(7)
    expect((await mcp.json("find", { where: [{ path: ["i"], equals: 7 }] })).matches).toEqual([
      { id: "n7", type: "A" },
    ])
    expect((await mcp.json("check")).ok).toBe(true)
    expect(await mcp.error("node", {})).toMatch(/BAD_INPUT/)
    const opened = await mcp.json("open", { path: archive })
    expect(opened.source.archive).toBe(archive)
    expect(tempDirs()).toHaveLength(1)
    await expectCleanExit(mcp)
    expect({ ...snapshot(site.site), ...snapshot(path.dirname(archive)) }).toEqual(before)
  })
})
