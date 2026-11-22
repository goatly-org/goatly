import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import pkg from "../package.json" with { type: "json" }
import { TEMP_PREFIX } from "../src/offline/temp"
import { binCommand, built, cliEnv, hasBun } from "./offline-cli-helpers"
import {
  expectUnchanged,
  makeSite,
  membersOf,
  packTgz,
  scratch,
  snapshot,
  testNode,
  type Snapshot,
} from "./offline-helpers"

// `little-gatsby-devtools mcp` over stdio, driven by a minimal newline-delimited JSON-RPC client
// (the bin needs the built dist/cli.js: `pnpm build` in this package)

const { root, fresh } = scratch("mcp")
/** HOME of the servers; their TMPDIR is home/tmp (to see their temp dirs removed) */
const home = path.join(root, "home")
const tempDirs = () =>
  fs.readdirSync(path.join(home, "tmp")).filter((f) => f.startsWith(TEMP_PREFIX))

const TOOLS = ["check", "node", "nodes", "stats"].map((t) => `lg-datastore_${t}`)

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
    env: cliEnv(home),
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

/** a store with values to cut */
async function makeValueStore(dir: string) {
  const ds = new LogFileDataStore({ dir })
  await ds.load()
  ds.setNode(testNode("big", "Blob", { body: BIG }))
  ds.setNode(testNode("huge", "Blob", { body: HUGE }))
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
  let init: any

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
    init = await mcp.initialize()
  })

  afterAll(async () => {
    if (mcp.child.exitCode === null) mcp.child.kill("SIGKILL")
    expectUnchanged(siteBefore, site.site)
    expectUnchanged(valuesBefore, values)
  })

  it("introduces itself with its name, version and instructions", () => {
    expect(init.result.serverInfo).toEqual({
      name: "little-gatsby-datastore",
      version: pkg.version,
    })
    expect(init.result.instructions).toMatch(/^Read-only inspector of a little-gatsby logfile/)
    expect(init.result.instructions).toContain("lg-datastore_stats")
    expect(init.result.capabilities.tools).toBeDefined()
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
  })

  it("answers each tool, naming the input", async () => {
    const stats = await mcp.json("stats")
    expect(stats).toMatchObject({ store: "logfile", nodes: 301, source: { input: site.site } })
    // (a live store's fields: offline nothing is pending, and dirty would always read true)
    for (const live of ["pendingWrites", "changed", "dirty", "cache"])
      expect(stats.logfile, live).not.toHaveProperty(live)
    expect(stats.logfile).toMatchObject({ dataId: site.dataId, fileEnd: expect.any(Number) })
    const first = await mcp.json("nodes")
    expect(first).toMatchObject({ input: site.site, total: 301, offset: 0, limit: 50 })
    expect(first.rows).toHaveLength(50)
    expect((await mcp.json("nodes", { limit: 1000 })).limit).toBe(200)
    const part = await mcp.json("node", { id: "n42", path: ["internal", "type"] })
    expect(part).toMatchObject({
      input: site.site,
      found: true,
      id: "n42",
      path: ["internal", "type"],
      value: "B",
      truncated: false,
    })
    expect(await mcp.json("node", { id: "u0" })).toEqual({
      input: site.site,
      found: false,
      id: "u0",
    })
    expect(await mcp.json("check")).toMatchObject({ input: site.site, ok: true, errors: 0 })
  })

  it("answers bad input with isError results", async () => {
    expect(await mcp.error("nodes", { limit: "2" })).toMatch(/BAD_INPUT: limit/)
    expect(await mcp.error("node", {})).toMatch(/BAD_INPUT: id/)
    expect(await mcp.error("node", { id: "n1", path: "internal" })).toMatch(/BAD_INPUT: path/)
    expect(await mcp.error("node", { id: "n42", path: ["internal", "nope"] })).toMatch(
      /NOT_FOUND: no value at \["internal","nope"\]/,
    )
    const unknown = await mcp.request("tools/call", { name: "lg-datastore_export", arguments: {} })
    expect(unknown.result?.isError ?? unknown.error).toBeTruthy()
    // (the server still answers)
    expect((await mcp.json("stats")).nodes).toBe(301)
  })

  it("bounds node values (maxBytes 1 KiB to 1 MiB)", async () => {
    const other = startMcp([values])
    await other.initialize()
    const big = await other.json("node", { id: "big", path: ["body"] })
    expect(big).toMatchObject({ truncated: false, value: BIG })
    const cut = await other.json("node", { id: "big", maxBytes: 2048 })
    expect(cut.truncated).toBe(true)
    expect(cut.value).toBeUndefined()
    expect(cut.json.startsWith('{"id":"big"')).toBe(true)
    expect(Buffer.byteLength(cut.json)).toBeLessThanOrEqual(2048)
    // (below the minimum: 1 KiB)
    const tiny = await other.json("node", { id: "big", maxBytes: 10 })
    expect(Buffer.byteLength(tiny.json)).toBeLessThanOrEqual(1024)
    expect(Buffer.byteLength(tiny.json)).toBeGreaterThan(900)
    // (above the maximum: 1 MiB)
    const huge = await other.call("node", { id: "huge", maxBytes: 100 * 1024 * 1024 })
    const text = huge.content[0]!.text
    expect(Buffer.byteLength(text)).toBeLessThan(1.1 * 1024 * 1024)
    expect(JSON.parse(text).truncated).toBe(true)
    await expectCleanExit(other)
  })

  it("exits 0 when stdin closes, leaving the input and the working directory as they were", async () => {
    await expectCleanExit(mcp)
    expectUnchanged(siteBefore, site.site)
  })
})

describe.runIf(built)("MCP server: an input that cannot be opened", () => {
  it("exits 2 with nothing on stdout (64 without an input)", async () => {
    const missing = startMcp([path.join(root, "nope")])
    expect((await missing.exited).code).toBe(2)
    expect(missing.stderr()).toMatch(/NOT_FOUND/)
    expect(missing.lines).toEqual([])
    const none = startMcp([])
    expect((await none.exited).code).toBe(64)
    expect(none.lines).toEqual([])
    expect(tempDirs()).toEqual([])
  })
})

describe.runIf(built && hasBun)("MCP server with Bun", () => {
  it("serves an archive with Bun", async () => {
    const site = await makeSite(fresh("site"), { nodes: 30, unpersisted: 2, tornLog: true })
    const archive = path.join(fresh("archives"), "cache.tgz")
    fs.mkdirSync(path.dirname(archive))
    fs.writeFileSync(archive, packTgz(membersOf(site.cache, ".cache/")))
    const before = snapshot(path.dirname(archive))
    const mcp = startMcp([archive], "Bun")
    const init = await mcp.initialize()
    expect(init.result.serverInfo.name).toBe("little-gatsby-datastore")
    const { result } = await mcp.request("tools/list")
    expect(result.tools.map((t: any) => t.name).sort()).toEqual(TOOLS)
    const stats = await mcp.json("stats")
    expect(stats).toMatchObject({ nodes: 31, source: { archive } })
    expect(tempDirs()).toHaveLength(1)
    expect((await mcp.json("node", { id: "n7", path: ["i"] })).value).toBe(7)
    expect((await mcp.json("check")).ok).toBe(true)
    expect(await mcp.error("node", {})).toMatch(/BAD_INPUT/)
    await expectCleanExit(mcp)
    expectUnchanged(before, path.dirname(archive))
  })
})
