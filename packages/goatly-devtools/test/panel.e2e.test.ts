import { spawn, type ChildProcess } from "node:child_process"
import { stripVTControlCharacters } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  RPC,
  STATE_KEY,
  type LiveState,
  type NodeDetail,
  type Shown,
  type Summary,
} from "../src/protocol"
import { errorCode } from "../src/client/rpc"
import {
  chromium,
  connectPanel,
  coreBin,
  devtoolsFixtureCopy,
  freePort,
  newPage,
  pipeStdio,
  stopProcess,
  waitForDevelop,
  type PanelClient,
  removeSite,
} from "./e2e-helpers"
import { hasBun } from "./offline-cli-helpers"

// The Datastore panel in a real `goatly develop` of test/fixtures/devtools: DevTools serves
// it, its RPC functions answer over the side-car WebSocket and over SSE, the shared state follows
// POST /__refresh, and a develop that stops and starts again restores the store the panel read.

/** the fixture's Things in a fresh develop */
const THINGS = 1234

type Obj = Extract<Shown, { t: "obj" }>
const entry = (value: Shown, key: string): Shown | undefined =>
  (value as Obj).entries.find(([k]) => k === key)?.[1]
/** ends of develop's "refreshing data" activity (the rebuild after a data change) in its output */
const refreshesDone = (output: string) =>
  output.match(/^(success|error) refreshing data\b/gm)?.length ?? 0

function panelSuite(runtime: "Node" | "Bun", port: number, browser: boolean) {
  const origin = `http://localhost:${port}`
  let site: string
  let child: ChildProcess | undefined
  let output = ""
  let panel: PanelClient
  /** POST /__refresh calls so far (each adds a Thing; a restart needs EXTRA_THINGS) */
  let refreshes = 0

  async function start() {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ENABLE_GATSBY_REFRESH_ENDPOINT: "true",
      EXTRA_THINGS: String(refreshes),
    }
    delete env.GOATLY_SILENT
    delete env.GOATLY_DEVTOOLS_AUTH
    const [command, args] =
      runtime === "Bun"
        ? ["bun", ["--bun", coreBin, "develop", "-p", String(port)]]
        : [process.execPath, [coreBin, "develop", "-p", String(port)]]
    child = spawn(command, args, { cwd: site, stdio: pipeStdio, env })
    output = ""
    // (without colors: they are on in CI, and the checks below match line starts)
    const collect = (d: unknown) => (output += stripVTControlCharacters(String(d)))
    child.stdout!.on("data", collect)
    child.stderr!.on("data", collect)
    await waitForDevelop(child, port, `develop (${runtime})`)
    panel = await connectPanel(`${origin}/__goatly-datastore/`, "websocket")
  }

  async function stop() {
    panel?.client.close?.()
    await stopProcess(child)
  }

  /** ids by type, from the panel's node list */
  async function idsOf(type: string, limit = 10) {
    const page = await panel.call(RPC.nodes, { type, limit })
    return page.rows.map((row) => row.id)
  }

  /**
   * POST /__refresh, then wait for the panel to see one more Thing and for develop to be idle again
   * (it rebuilds after the response; a develop stopped meanwhile does not keep its store)
   */
  async function refresh(things: number) {
    const done = refreshesDone(output)
    const response = await fetch(`${origin}/__refresh`, { method: "POST" })
    expect(response.status).toBe(200)
    refreshes++
    await expect
      .poll(async () => {
        const summary = await panel.call(RPC.summary)
        return summary.types.find((row) => row.type === "Thing")?.count
      })
      .toBe(things + 1)
    await expect.poll(() => refreshesDone(output), { timeout: 30_000 }).toBeGreaterThan(done)
    expect(output).not.toMatch(/^error refreshing data\b/m)
  }

  beforeAll(async () => {
    site = devtoolsFixtureCopy()
    await start()
  })
  afterAll(async () => {
    await stop()
    removeSite(site)
  })

  it("serves DevTools, the panel and its connection descriptor", async () => {
    const devtools = await fetch(`${origin}/__devtools/`)
    expect(devtools.status).toBe(200)
    expect(await devtools.text()).toContain("<html")

    const html = await fetch(`${origin}/__goatly-datastore/`)
    expect(html.status).toBe(200)
    const text = await html.text()
    expect(text).toContain("<title>Datastore</title>")
    const script = /src="\.\/(assets\/index-[^"]+\.js)"/.exec(text)?.[1]
    expect(script).toBeDefined()
    expect((await fetch(`${origin}/__goatly-datastore/${script}`)).status).toBe(200)

    const meta = await (await fetch(`${origin}/__goatly-datastore/__connection.json`)).json()
    expect(meta.websocket.port).toBeGreaterThanOrEqual(9777)
    expect(meta.websocket.port).toBeLessThanOrEqual(9877)
    expect(meta.sse.path).toEqual(expect.stringContaining("__sse"))

    expect(output).not.toMatch(/goatly-devtools\]/)
  })

  it("answers every RPC function over the side-car WebSocket", async () => {
    const { call } = panel
    expect(panel.client.transport).toBe("websocket")

    const summary = await call(RPC.summary)
    expect(summary).toMatchObject({ store: "logfile", inspectable: true, canListNodes: true })
    const counts = Object.fromEntries(summary.types.map((row) => [row.type, row.count]))
    expect(counts).toMatchObject({ Thing: THINGS, Parent: 1, Child: 3, Long: 1, Values: 1 })
    expect(summary.logfile!.fileEnd).toBeGreaterThan(0)

    const page = await call(RPC.nodes, { type: "Thing", limit: 100 })
    expect(page).toMatchObject({ total: THINGS, offset: 0, limit: 100 })
    expect(page.rows).toHaveLength(100)

    const [parentId] = await idsOf("Parent")
    const parent = (await call(RPC.node, { id: parentId }))!
    expect(parent).toMatchObject({ id: parentId, type: "Parent", parent: null, childrenTotal: 3 })
    expect(await call(RPC.node, { id: "no such node" })).toBeNull()

    // the 5,000 characters string: cut in the node, in full by its path and the detail's revision;
    // STALE once that is not the node's revision any more (errors reach the client with their code)
    const [longId] = await idsOf("Long")
    const long = (await call(RPC.node, { id: longId }))!
    expect(entry(long.value, "text")).toMatchObject({ t: "str", len: 5000 })
    const text = await call(RPC.value, { id: longId, path: ["text"], revision: long.revision })
    expect(text!.value).toEqual({ t: "str", v: "0123456789".repeat(500), len: 5000 })
    const stale = await call(RPC.value, {
      id: longId,
      path: ["text"],
      revision: `${long.revision} (earlier)`,
    }).catch((error: unknown) => error)
    expect(errorCode(stale)).toBe("STALE")
    await expect(call(RPC.value, { id: longId, path: ["nope", 1] })).rejects.toThrow(/NOT_FOUND/)

    // values JSON can't hold arrive tagged, as the store's codec kept them
    const [valuesId] = await idsOf("Values")
    const values = (await call(RPC.node, { id: valuesId }))!.value
    expect(entry(values, "big")).toEqual({ t: "bigint", v: "12345678901234567890" })
    expect(entry(values, "notANumber")).toEqual({ t: "num", special: "NaN" })
    expect(entry(values, "bytes")).toMatchObject({ t: "bytes", len: 4, hex: "010203fa" })

    const json = (await call(RPC.nodeJson, { id: valuesId }))!
    expect(JSON.parse(json.json)).toMatchObject({ id: valuesId, big: "12345678901234567890" })
  })

  it("answers over SSE too", async () => {
    const sse = await connectPanel(`${origin}/__goatly-datastore/`, "sse")
    try {
      expect(sse.client.transport).toBe("sse")
      const [summary, own] = await Promise.all([sse.call(RPC.summary), panel.call(RPC.summary)])
      expect(summary.stamp).toEqual(own.stamp)
      const [parentId] = await idsOf("Parent")
      expect((await sse.call(RPC.node, { id: parentId }))!.children).toHaveLength(3)
    } finally {
      sse.client.close?.()
    }
  })

  it.skipIf(!browser || !chromium)(
    "shows the panel in the DevTools dock and on its own",
    async () => {
      const instance = await chromium.launch()
      try {
        // the dock
        const dock = await newPage(instance)
        await dock.page.setViewportSize({ width: 1400, height: 900 })
        // DevTools loads its icons from the Iconify API: answer every request that leaves the
        // develop server here, so the test needs no network and any other failed load still fails
        await dock.page.route(
          (url: URL) => url.origin !== origin,
          (route: any) =>
            route.fulfill({
              contentType: "image/svg+xml",
              headers: { "access-control-allow-origin": "*" },
              body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>',
            }),
        )
        await dock.page.goto(`${origin}/__devtools/`)
        await dock.page.getByRole("button", { name: "Datastore" }).click()
        const summary = await panel.call(RPC.summary)
        const nodes = `${summary.nodes.toLocaleString("en-US")} nodes`
        const frame = dock.page.frameLocator('iframe[src*="__goatly-datastore"]')
        await expect.poll(() => frame.locator(".topbar").textContent()).toContain(nodes)
        expect(dock.errors).toEqual([])

        // on its own, deep-linked
        const [thingId, otherId] = await idsOf("Thing")
        const { page, errors } = await newPage(instance)
        await page.setViewportSize({ width: 1400, height: 900 })
        await page.goto(`${origin}/__goatly-datastore/#/`)
        await expect.poll(() => page.locator(".topbar").textContent()).toContain(nodes)
        await expect.poll(() => page.locator("main, .app").first().textContent()).toContain("Thing")

        await page.goto(`${origin}/__goatly-datastore/#/nodes?type=Thing`)
        await expect.poll(() => page.locator("tbody tr").count()).toBe(100)
        await expect.poll(() => page.locator("body").textContent()).toContain(otherId)
        await page.locator('input[type="search"]').fill(thingId)
        await expect.poll(() => page.locator("tbody tr").count()).toBe(1)
        await page.locator("tbody tr a.mono", { hasText: thingId }).click()
        await expect.poll(() => page.locator("h1.node-id").textContent()).toBe(thingId)
        expect(decodeURIComponent(new URL(page.url()).hash)).toBe(`#/node/${thingId}`)

        const [valuesId] = await idsOf("Values")
        await page.goto(`${origin}/__goatly-datastore/#/node/${encodeURIComponent(valuesId)}`)
        await expect.poll(() => page.locator("h1.node-id").textContent()).toBe(valuesId)
        await expect
          .poll(() => page.locator("body").textContent())
          .toContain("12345678901234567890")

        // the long string, loaded in full
        const [longId] = await idsOf("Long")
        await page.goto(`${origin}/__goatly-datastore/#/node/${encodeURIComponent(longId)}`)
        const more = page.getByText("…(4,000 more chars)")
        await expect.poll(() => more.count()).toBe(1)
        await page.getByRole("button", { name: "load full string" }).click()
        await expect.poll(() => more.count()).toBe(0)
        expect(await page.locator("body").textContent()).toContain("0123456789".repeat(500))

        // live: the open overview follows /__refresh without a reload
        await page.goto(`${origin}/__goatly-datastore/#/`)
        await expect.poll(() => page.locator(".topbar").textContent()).toContain(nodes)
        await refresh(THINGS + refreshes)
        const after = `${(summary.nodes + 1).toLocaleString("en-US")} nodes`
        await expect.poll(() => page.locator(".topbar").textContent()).toContain(after)

        expect(errors).toEqual([])
      } finally {
        await instance.close()
      }
    },
  )

  it("follows POST /__refresh in its node list and shared state", async () => {
    const state = await panel.client.sharedState.get<LiveState>(STATE_KEY)
    const before = state.value()
    const summary = await panel.call(RPC.summary)
    expect(before.stamp.nodes).toBe(summary.nodes)
    const updated = new Promise<LiveState>((resolve) =>
      state.on("updated", (value) => {
        if (value.stamp.nodes === summary.nodes + 1) resolve(value)
      }),
    )

    await refresh(THINGS + refreshes)
    const live = await updated
    expect(live.stamp.version!).toBeGreaterThan(before.stamp.version!)
    expect(live.changedAt).toBeGreaterThanOrEqual(before.changedAt)
    const next = await panel.call(RPC.summary)
    expect(next.nodes).toBe(summary.nodes + 1)
    expect(next.stamp.version!).toBeGreaterThanOrEqual(live.stamp.version!)
    const things = await panel.call(RPC.nodes, { type: "Thing", limit: 1 })
    expect(things.total).toBe(THINGS + refreshes)
  })

  it("leaves the store as develop wrote it: a restart restores the same nodes", async () => {
    const before = await panel.call(RPC.summary)
    const ids = [
      ...(await idsOf("Thing", 5)),
      ...(await idsOf("Parent")),
      ...(await idsOf("Child")),
      ...(await idsOf("Long")),
      ...(await idsOf("Values")),
    ]
    const sample = async () => {
      const details = await Promise.all(ids.map((id) => panel.call(RPC.node, { id })))
      return details.map((detail) => digestsOf(detail))
    }
    const digests = await sample()

    // (SIGTERM: develop persists the store and exits)
    await stop()
    expect(child!.exitCode ?? child!.signalCode).not.toBeNull()
    expect(output).not.toContain("Data was still being refreshed")
    await start()

    const after = await panel.call(RPC.summary)
    expect(after.nodes).toBe(before.nodes)
    const counts = (summary: Summary) => summary.types.map(({ type, count }) => [type, count])
    expect(counts(after)).toEqual(counts(before))
    // it loaded the persisted index and went on with the same segments, not truncated; the nodes
    // sourced again were unchanged
    expect(after.logfile!.pendingWrites).toBe(0)
    expect(after.logfile!.segments.map((s) => s.id)).toEqual(
      expect.arrayContaining(before.logfile!.segments.map((s) => s.id)),
    )
    expect(after.logfile!.snapshotId).not.toBeNull()
    expect(after.logfile!.fileEnd).toBeGreaterThanOrEqual(before.logfile!.fileEnd)
    expect(after.logfile!.changed).toBeLessThan(10)
    expect(await sample()).toEqual(digests)
    const [longId] = await idsOf("Long")
    const text = (await panel.call(RPC.value, { id: longId, path: ["text"] }))!.value
    expect(text).toMatchObject({ t: "str", len: 5000 })
    expect(output).not.toMatch(/\b(error|warn)/i)
  })
}

function digestsOf(detail: NodeDetail | null) {
  return detail && { id: detail.id, digest: detail.digest, contentDigest: detail.contentDigest }
}

const nodePort = await freePort()
const bunPort = await freePort()

describe("Datastore panel in develop", () => panelSuite("Node", nodePort, true))

describe.runIf(hasBun)("Datastore panel in develop with Bun", () =>
  panelSuite("Bun", bunPort, false),
)
