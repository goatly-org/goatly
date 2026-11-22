import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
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
  newPage,
  stopProcess,
  waitForDevelop,
  type PanelClient,
} from "./e2e-helpers"

// The Datastore panel in a real `little-gatsby develop` of test/fixtures/devtools: DevTools serves
// it, its RPC functions answer over the side-car WebSocket and over SSE, the shared state follows
// POST /__refresh, and a develop that stops and starts again restores the store the panel read.

const hasBun = spawnSync("bun", ["--bun", "--version"]).status === 0
/** screenshots of the panel (light and dark), for review */
const SCREENS = process.env.LG_DEVTOOLS_SCREENS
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
    delete env.LITTLE_GATSBY_SILENT
    delete env.LG_DEVTOOLS_AUTH
    const [command, args] =
      runtime === "Bun"
        ? ["bun", ["--bun", coreBin, "develop", "-p", String(port)]]
        : [process.execPath, [coreBin, "develop", "-p", String(port)]]
    child = spawn(command, args, { cwd: site, stdio: "pipe", env })
    output = ""
    // (without colors: they are on in CI, and the checks below match line starts)
    const collect = (d: unknown) => (output += stripVTControlCharacters(String(d)))
    child.stdout!.on("data", collect)
    child.stderr!.on("data", collect)
    await waitForDevelop(child, port, `develop (${runtime})`)
    panel = await connectPanel(origin, "websocket")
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
    fs.rmSync(site, { recursive: true, force: true })
  })

  it("serves DevTools, the panel and its connection descriptor", async () => {
    const devtools = await fetch(`${origin}/__devtools/`)
    expect(devtools.status).toBe(200)
    expect(await devtools.text()).toContain("<html")

    const html = await fetch(`${origin}/__lg-datastore/`)
    expect(html.status).toBe(200)
    const text = await html.text()
    expect(text).toContain("<title>Datastore</title>")
    const script = /src="\.\/(assets\/index-[^"]+\.js)"/.exec(text)?.[1]
    expect(script).toBeDefined()
    expect((await fetch(`${origin}/__lg-datastore/${script}`)).status).toBe(200)

    const meta = await (await fetch(`${origin}/__lg-datastore/__connection.json`)).json()
    expect(meta.websocket.port).toBeGreaterThanOrEqual(9777)
    expect(meta.websocket.port).toBeLessThanOrEqual(9877)
    expect(meta.sse.path).toEqual(expect.stringContaining("__sse"))

    expect(output).not.toMatch(/little-gatsby-devtools\]/)
  })

  it("answers every RPC function over the side-car WebSocket", async () => {
    const { call } = panel
    expect(panel.client.transport).toBe("websocket")

    const summary = await call(RPC.summary)
    expect(summary).toMatchObject({ store: "logfile", inspectable: true, canListNodes: true })
    const counts = Object.fromEntries(summary.types.map((row) => [row.type, row.count]))
    expect(counts).toMatchObject({ Thing: THINGS, Parent: 1, Child: 3, Long: 1, Values: 1 })
    expect(summary.nodes).toBe(summary.types.reduce((sum, row) => sum + row.count, 0))
    expect(summary.stamp.nodes).toBe(summary.nodes)
    const logfile = summary.logfile!
    expect(logfile.fileEnd).toBeGreaterThan(0)
    expect(logfile.liveBytes).toBe(logfile.fileEnd - logfile.garbage)
    expect(logfile.files).toContainEqual(
      expect.objectContaining({ name: `data-${logfile.dataId}`, role: "data" }),
    )

    // paging, search, status
    const first = await call(RPC.nodes, { type: "Thing", limit: 100 })
    expect(first).toMatchObject({ total: THINGS, offset: 0, limit: 100 })
    expect(first.rows).toHaveLength(100)
    expect(first.rows[0]).toMatchObject({ type: "Thing", parent: null })
    const last = await call(RPC.nodes, { type: "Thing", offset: 1200, limit: 100 })
    expect(last.rows).toHaveLength(THINGS - 1200)
    const all = await call(RPC.nodes, { limit: 500 })
    expect(all.total).toBe(summary.nodes)
    const id = first.rows[42].id
    const found = await call(RPC.nodes, { search: id.slice(0, 13).toUpperCase() })
    expect(found.rows.map((row) => row.id)).toContain(id)
    expect((await call(RPC.nodes, { search: id })).rows[0].id).toBe(id)
    const pending = await call(RPC.nodes, { type: "Thing", status: "pending" })
    const written = await call(RPC.nodes, { type: "Thing", status: "written" })
    expect(pending.total + written.total).toBe(THINGS)
    expect((await call(RPC.nodes, { limit: 10_000 })).limit).toBe(500)
    await expect(call(RPC.nodes, { status: "stale" as "all" })).rejects.toThrow(/BAD_INPUT/)

    // a parent with its children
    const [parentId] = await idsOf("Parent")
    const parent = (await call(RPC.node, { id: parentId }))!
    expect(parent).toMatchObject({ id: parentId, type: "Parent", parent: null, childrenTotal: 3 })
    expect(parent.digest).toBe(parent.contentDigest)
    expect(parent.children).toHaveLength(3)
    for (const ref of parent.children)
      expect(ref).toMatchObject({ exists: true, type: "Child", parentMatches: true })
    expect(parent.record).toMatchObject({ pending: expect.any(Boolean) })
    const childDetail = (await call(RPC.node, { id: parent.children[0].id }))!
    expect(childDetail.parent).toEqual({ id: parentId, exists: true, type: "Parent" })
    expect(await call(RPC.node, { id: "no such node" })).toBeNull()

    // the 5,000 characters string: cut in the node, in full by its path
    const [longId] = await idsOf("Long")
    const long = (await call(RPC.node, { id: longId }))!
    expect(entry(long.value, "text")).toMatchObject({ t: "str", len: 5000 })
    expect((entry(long.value, "text") as { v: string }).v).toHaveLength(1000)
    const text = (await call(RPC.value, { id: longId, path: ["text"] }))!
    expect(text.value).toEqual({ t: "str", v: "0123456789".repeat(500), len: 5000 })
    // by the revision of the detail it was cut in, as the panel asks: STALE once that is not the
    // node's revision any more (the error reaches the client with its code)
    expect(long.revision).toEqual(expect.any(String))
    const byRevision = await call(RPC.value, {
      id: longId,
      path: ["text"],
      revision: long.revision,
    })
    expect(byRevision!.value).toEqual(text.value)
    const stale = await call(RPC.value, {
      id: longId,
      path: ["text"],
      revision: `${long.revision} (earlier)`,
    }).catch((error: unknown) => error)
    expect(errorCode(stale)).toBe("STALE")
    await expect(call(RPC.value, { id: longId, path: ["nope", 1] })).rejects.toThrow(/NOT_FOUND/)

    // values JSON can't hold, as the store's codec kept them
    const [valuesId] = await idsOf("Values")
    const values = (await call(RPC.node, { id: valuesId }))!.value
    expect(entry(values, "big")).toEqual({ t: "bigint", v: "12345678901234567890" })
    expect(entry(values, "notANumber")).toEqual({ t: "num", special: "NaN" })
    expect(entry(values, "infinity")).toEqual({ t: "num", special: "Infinity" })
    expect(entry(values, "bytes")).toMatchObject({ t: "bytes", len: 4, hex: "010203fa" })
    expect(entry(values, "map")).toMatchObject({ t: "map", size: 2 })
    expect(entry(values, "set")).toMatchObject({ t: "set", size: 2 })
    const thing = (await call(RPC.node, { id }))!.value
    expect(entry(thing, "createdAt")).toMatchObject({ t: "date" })
    const tags = (await call(RPC.value, { id, path: ["tags"] }))!.value
    expect(tags).toMatchObject({ t: "arr", len: 3, offset: 0, more: 0 })
    expect((tags as Extract<Shown, { t: "arr" }>).items[0]).toEqual({
      t: "str",
      v: "thing",
      len: 5,
    })

    // JSON of a node
    const json = (await call(RPC.nodeJson, { id: valuesId }))!
    expect(json.truncated).toBe(false)
    expect(JSON.parse(json.json)).toMatchObject({ id: valuesId, big: "12345678901234567890" })
    expect(await call(RPC.nodeJson, { id: "no such node" })).toBeNull()
  })

  it("answers over SSE too", async () => {
    const sse = await connectPanel(origin, "sse")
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
        await dock.page.goto(`${origin}/__devtools/`)
        await dock.page.getByRole("button", { name: "Datastore" }).click()
        const summary = await panel.call(RPC.summary)
        const nodes = `${summary.nodes.toLocaleString("en-US")} nodes`
        const frame = dock.page.frameLocator('iframe[src*="__lg-datastore"]')
        await expect.poll(() => frame.locator(".topbar").textContent()).toContain(nodes)
        await screenshot(dock.page, "dock")
        // (offline, DevTools' own Iconify icons fail to load)
        expect(dock.errors.filter((e) => !/Failed to load resource: net::ERR_/.test(e))).toEqual([])

        // on its own, deep-linked
        const [thingId, otherId] = await idsOf("Thing")
        const { page, errors } = await newPage(instance)
        await page.setViewportSize({ width: 1400, height: 900 })
        for (const scheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: scheme })
          await page.goto(`${origin}/__lg-datastore/#/`)
          await expect.poll(() => page.locator(".topbar").textContent()).toContain(nodes)
          await expect
            .poll(() => page.locator("main, .app").first().textContent())
            .toContain("Thing")
          await screenshot(page, `overview-${scheme}`)

          await page.goto(`${origin}/__lg-datastore/#/nodes?type=Thing`)
          await expect.poll(() => page.locator("tbody tr").count()).toBe(100)
          await expect.poll(() => page.locator("body").textContent()).toContain(otherId)
          await screenshot(page, `nodes-${scheme}`)
          await page.locator('input[type="search"]').fill(thingId)
          await expect.poll(() => page.locator("tbody tr").count()).toBe(1)
          await page.locator("tbody tr a.mono", { hasText: thingId }).click()
          await expect.poll(() => page.locator("h1.node-id").textContent()).toBe(thingId)
          expect(decodeURIComponent(new URL(page.url()).hash)).toBe(`#/node/${thingId}`)

          const [valuesId] = await idsOf("Values")
          await page.goto(`${origin}/__lg-datastore/#/node/${encodeURIComponent(valuesId)}`)
          await expect.poll(() => page.locator("h1.node-id").textContent()).toBe(valuesId)
          await expect
            .poll(() => page.locator("body").textContent())
            .toContain("12345678901234567890")
          await screenshot(page, `detail-${scheme}`)
        }

        // the long string, loaded in full
        const [longId] = await idsOf("Long")
        await page.goto(`${origin}/__lg-datastore/#/node/${encodeURIComponent(longId)}`)
        const more = page.getByText("…(4,000 more chars)")
        await expect.poll(() => more.count()).toBe(1)
        await page.getByRole("button", { name: "load full string" }).click()
        await expect.poll(() => more.count()).toBe(0)
        expect(await page.locator("body").textContent()).toContain("0123456789".repeat(500))
        await screenshot(page, "long-dark")

        // live: the open overview follows /__refresh without a reload
        await page.goto(`${origin}/__lg-datastore/#/`)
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
    // it loaded the persisted index and went on with the same data file, not truncated; the nodes
    // sourced again were unchanged
    expect(after.logfile).toMatchObject({ dataId: before.logfile!.dataId, pendingWrites: 0 })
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

async function screenshot(page: any, name: string) {
  if (!SCREENS) return
  fs.mkdirSync(SCREENS, { recursive: true })
  await page.screenshot({ path: path.join(SCREENS, `${name}.png`), fullPage: false })
}

describe("Datastore panel in develop", () => panelSuite("Node", 9381, true))

describe.runIf(hasBun)("Datastore panel in develop with Bun", () => panelSuite("Bun", 9386, false))
