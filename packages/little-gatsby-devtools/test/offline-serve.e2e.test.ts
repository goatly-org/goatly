import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { connectDevframe, type DevframeRpcClient } from "devframe/client"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { RPC, type Summary } from "../src/protocol"
import { chromium, newPage, type Call } from "./e2e-helpers"
import { binCommand, built, cliEnv, hasBun } from "./offline-cli-helpers"
import { expectUnchanged, makeSite, snapshot, tempRoot, type Snapshot } from "./offline-helpers"

// `little-gatsby-devtools serve`: the Datastore panel over a store saved on disk, on its own
// devframe server (needs the built bin and panel: `pnpm build` in this package). Its page and
// connection descriptor, the RPC functions over WebSocket (SSE on Bun) with the offline source,
// no HTTP MCP route, devframe's one-time code, the panel in a browser, and SIGINT / SIGTERM.

const root = tempRoot("serve")
let site: Awaited<ReturnType<typeof makeSite>>
let before: Snapshot

beforeAll(async () => {
  site = await makeSite(path.join(root, "site"), { nodes: 300, unpersisted: 20, tornLog: true })
  before = snapshot(site.site)
})
/** every server started (killed after the tests) */
const all: Served[] = []
afterAll(async () => {
  await Promise.all(all.map((served) => stop(served, "SIGKILL")))
  fs.rmSync(root, { recursive: true, force: true })
})

interface Served {
  child: ChildProcess
  home: string
  cwd: string
  output: () => { stdout: string; stderr: string }
  /** the URL printed (human) or the JSON line (--json) */
  ready: Promise<string>
  exited: Promise<number | null>
}

let homes = 0

/** spawns `serve` with HOME, TMPDIR and devframe's instance registry in a temp dir */
function serve(args: string[], runtime: "Node" | "Bun" = "Node"): Served {
  const home = path.join(root, `home-${++homes}`)
  const cwd = path.join(home, "cwd")
  fs.mkdirSync(cwd, { recursive: true })
  const [command, argv] = binCommand(["serve", ...args], runtime)
  const child = spawn(command, argv, { cwd, env: cliEnv(home), stdio: ["ignore", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout!.on("data", (d) => (stdout += stripVTControlCharacters(String(d))))
  child.stderr!.on("data", (d) => (stderr += stripVTControlCharacters(String(d))))
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)))
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`serve did not start:\n${stdout}\n${stderr}`)),
      30_000,
    )
    const check = () => {
      const line = /^(\{.*\}|Datastore panel for .*: (http:\/\/\S+))\n/m.exec(stdout)
      if (!line) return
      clearTimeout(timer)
      resolve(line[2] ?? line[1]!)
    }
    child.stdout!.on("data", check)
    void exited.then((code) => {
      clearTimeout(timer)
      reject(new Error(`serve exited with ${code}:\n${stdout}\n${stderr}`))
    })
  })
  ready.catch(() => {})
  const served = { child, home, cwd, output: () => ({ stdout, stderr }), ready, exited }
  all.push(served)
  return served
}

async function connect(url: string, transport: "websocket" | "sse") {
  ;(globalThis as { location?: unknown }).location = new URL(url)
  const response = await fetch(`${url}__connection.json`)
  const client = await connectDevframe({
    baseURL: url,
    connectionMeta: await response.json(),
    transport,
    simpleAuth: false,
    callTimeout: 30_000,
  })
  return { client, call: client.call as unknown as Call }
}

async function stop(served: Served, signal: NodeJS.Signals) {
  if (served.child.exitCode !== null) return served.child.exitCode
  served.child.kill(signal)
  return served.exited
}

function offlineSuite(runtime: "Node" | "Bun", port: number) {
  const transport = runtime === "Bun" ? "sse" : "websocket"
  let served: Served
  let url: string
  let client: DevframeRpcClient | undefined

  beforeAll(async () => {
    served = serve([site.site, "--port", String(port), "--no-open", "--no-auth"], runtime)
    url = await served.ready
  })
  afterAll(async () => {
    client?.close?.()
    await stop(served, "SIGKILL")
  })

  it("serves the panel and its connection descriptor, without an MCP route", async () => {
    expect(url).toBe(`http://localhost:${port}/`)
    expect(served.output().stdout).toBe(
      `Datastore panel for ${site.site} (logfile, 301 nodes): ${url}\n`,
    )
    const html = await fetch(url)
    expect(html.status).toBe(200)
    const text = await html.text()
    expect(text).toContain("<title>Datastore</title>")
    const script = /src="\.\/(assets\/index-[^"]+\.js)"/.exec(text)?.[1]
    expect((await fetch(`${url}${script}`)).status).toBe(200)

    const meta = await (await fetch(`${url}__connection.json`)).json()
    expect(meta.backend).toBe(transport)
    expect(meta.mcp).toBeUndefined()
    const mcp = await fetch(`${url}__mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    expect([404, 405]).toContain(mcp.status)
  })

  it(`answers the RPC functions over ${transport} with the offline source`, async () => {
    const panel = await connect(url, transport)
    client = panel.client
    expect(await client.ensureTrusted(10_000)).toBe(true)
    const summary: Summary = await panel.call(RPC.summary)
    expect(summary).toMatchObject({ store: "logfile", nodes: 301, inspectable: true })
    expect(summary.source).toMatchObject({
      mode: "offline",
      input: site.site,
      location: site.dir,
      readonly: true,
      writerVersion: "9.8.7",
    })
    expect((summary.source as { unpersistedBytes: number }).unpersistedBytes).toBeGreaterThan(0)
    const page = await panel.call(RPC.nodes, { type: "A", limit: 3 })
    expect(page).toMatchObject({ total: 150, limit: 3 })
    const node = (await panel.call(RPC.node, { id: "n51" }))!
    expect(node).toMatchObject({ id: "n51", type: "A", parent: { id: "n50", exists: true } })
    expect(node.digest).toBe(node.contentDigest)
    expect(await panel.call(RPC.node, { id: "u0" })).toBeNull()
    const json = (await panel.call(RPC.nodeJson, { id: "n51" }))!
    expect(JSON.parse(json.json)).toMatchObject({ id: "n51", i: 51 })
    expect((await panel.call(RPC.value, { id: "n5", path: ["deep"] }))!.value).toMatchObject({
      t: "obj",
    })
  })

  if (runtime === "Node")
    it.skipIf(!chromium)("shows the offline store in a browser", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(url)
        await expect.poll(() => page.locator(".topbar").textContent()).toContain("301 nodes")
        expect(await page.locator(".topbar .badge-warn").textContent()).toBe("offline")
        await expect.poll(() => page.locator("body").textContent()).toContain("Offline:")
        const body = (await page.locator("body").textContent())!
        expect(body).toContain("Persisted")
        expect(body).toContain(site.site)
        expect(body).not.toContain("Pending writes")
        expect(await page.locator("input[role=switch]").count()).toBe(0)
        await page.goto(`${url}#/node/n51`)
        await expect.poll(() => page.locator("h1.node-id").textContent()).toBe("n51")
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })

  it("stops on SIGINT with 130 and leaves the input and the cwd as they were", async () => {
    client?.close?.()
    client = undefined
    expect(await stop(served, "SIGINT")).toBe(130)
    expectUnchanged(before, site.site)
    expect(fs.readdirSync(served.cwd)).toEqual([])
    expect(fs.readdirSync(path.join(served.home, "tmp"))).toEqual([])
    const instances = path.join(served.home, "instances")
    expect(fs.existsSync(instances) ? fs.readdirSync(instances) : []).toEqual([])
  })
}

describe.runIf(built)("offline panel", () => {
  offlineSuite("Node", 9391)

  it("asks for devframe's one-time code by default, and stops on SIGTERM with 143", async () => {
    const served = serve([site.site, "--port", "9392", "--no-open"])
    const url = await served.ready
    await expect.poll(() => served.output().stderr).toContain("ask for a one-time code")
    const { client, call } = await connect(url, "websocket")
    try {
      await expect(client.ensureTrusted(1_500)).rejects.toThrow()
      await expect(call(RPC.summary)).rejects.toThrow()
      await client.requestAuthCode()
      await expect.poll(() => /\b(\d{6})\b/.exec(served.output().stdout)?.[1]).toBeDefined()
      const code = /\b(\d{6})\b/.exec(served.output().stdout)![1]!
      expect(await client.requestTrustWithCode(code)).toBe(true)
      expect((await call(RPC.summary)).source.mode).toBe("offline")
    } finally {
      client.close?.()
    }
    // (devframe keeps the trusted token in HOME)
    await expect
      .poll(() => fs.existsSync(path.join(served.home, ".lg-datastore/devframe/auth.json")))
      .toBe(true)
    expect(await stop(served, "SIGTERM")).toBe(143)
    expectUnchanged(before, site.site)
  })

  it("prints one JSON line with --json; a pinned port in use exits with 1", async () => {
    const served = serve([site.cache, "--json", "--no-auth", "--port", "9393"])
    const line = JSON.parse(await served.ready)
    expect(line).toEqual({
      url: "http://localhost:9393/",
      port: 9393,
      source: expect.objectContaining({ mode: "offline", input: site.cache, location: site.dir }),
    })
    const taken = serve([site.site, "--port", "9393", "--no-auth"])
    expect(await taken.exited).toBe(1)
    expect(taken.output().stderr).toContain("port 9393 is in use")
    expect(await stop(served, "SIGINT")).toBe(130)
    expect(served.output().stdout.trimEnd().split("\n")).toHaveLength(1)
    expectUnchanged(before, site.site)
  })
})

describe.runIf(built && hasBun)("offline panel with Bun", () => offlineSuite("Bun", 9394))
