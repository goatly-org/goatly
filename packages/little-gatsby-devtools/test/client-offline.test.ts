import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test } from "vitest"
import type { SourceInfo, Summary } from "../src/protocol"
import { PanelContext } from "../src/client/context"
import { NodesView } from "../src/client/nodes"
import { OverviewView } from "../src/client/overview"
import { parseHash } from "../src/client/router"
import { authorizeWithCode } from "../src/client/rpc"
import type { OfflineSource } from "../src/client/source"

// the panel's offline view (Summary.source), rendered to HTML, and the one-time code of the URL
// `serve` opens

const OFFLINE: OfflineSource = {
  mode: "offline",
  input: "/sites/blog/.cache",
  archive: null,
  location: "/sites/blog/.cache/data/datastore",
  readonly: true,
  writerVersion: "1.2.3",
  buildPersisted: true,
  unpersistedBytes: 0,
  notes: [],
  openedAt: 0,
}

function summary(source: SourceInfo): Summary {
  return {
    stamp: { version: 3, nodes: 2, dataId: "abc" },
    store: "logfile",
    inspectable: true,
    nodes: 2,
    maxCounter: 2,
    types: [{ type: "Thing", count: 2, typeIndex: 0 }],
    logfile: {
      dir: "/store",
      dataId: "abc",
      snapshotId: "s1",
      fileEnd: 2048,
      garbage: 0,
      liveBytes: 2048,
      garbageShare: 0,
      pendingWrites: 0,
      changed: 0,
      dirty: true,
      logEntries: 0,
      structures: 1,
      maxStructures: 8160,
      cache: { size: 0, max: 1000 },
      files: [{ name: "data-abc", size: 2048, role: "data" }],
    },
    canListNodes: true,
    source,
  }
}

const overview = (data: Summary) =>
  renderToStaticMarkup(
    createElement(OverviewView, {
      summary: { data, error: undefined, loading: false, stale: false },
    }),
  )

const nodes = (data: Summary, hash: string) => {
  const route = parseHash(hash)
  if (route.name !== "nodes") throw new Error(`not a nodes route: ${hash}`)
  const panel = { call: () => new Promise<never>(() => {}), tick: 0, refresh: () => {} }
  return renderToStaticMarkup(
    createElement(
      PanelContext.Provider,
      { value: panel },
      createElement(NodesView, {
        params: route,
        summary: { data, error: undefined, loading: false, stale: false },
      }),
    ),
  )
}

describe("overview", () => {
  test("live: the develop fields, no Offline note", () => {
    const html = overview(summary({ mode: "live" }))
    expect(html).not.toContain("Offline:")
    for (const label of ["Pending writes", "Changed since persist", "Dirty", "Cache"])
      expect(html).toContain(`>${label}<`)
    expect(html).toContain("<span>Written <strong")
    expect(html).not.toContain("Persisted")
    expect(html).toContain("this panel shows the live store")
  })

  test("offline: the note, Persisted, no develop-only fields", () => {
    const html = overview(summary(OFFLINE))
    expect(html).toContain("<strong>Offline:</strong>")
    expect(html).toContain("/sites/blog/.cache</code>, opened read-only, as saved by the build")
    expect(html).toContain("Writer: little-gatsby <code")
    expect(html).toContain(">1.2.3<")
    for (const label of ["Pending writes", "Changed since persist", "Dirty", "Cache"])
      expect(html).not.toContain(`>${label}<`)
    expect(html).toContain("<span>Persisted <strong")
    expect(html).not.toContain("Written")
    expect(html).toContain(">Log entries<")
    expect(html).not.toContain("live store")
  })

  test("offline: no writer when unknown, the conditional lines and notes", () => {
    const html = overview(
      summary({
        ...OFFLINE,
        archive: "/x/cache.tgz",
        writerVersion: null,
        unpersistedBytes: 10,
        buildPersisted: false,
        notes: ["a <note>"],
      }),
    )
    expect(html).not.toContain("Writer:")
    expect(html).toContain(
      "Extracted from /x/cache.tgz to a temporary copy: /sites/blog/.cache/data",
    )
    expect(html).toContain("10 B past the persisted length")
    expect(html).toContain("The last build did not finish persisting.")
    // text, not markup
    expect(html).toContain("a &lt;note&gt;")
  })
})

describe("nodes", () => {
  test("live: the status filter and column", () => {
    const html = nodes(summary({ mode: "live" }), "#/nodes?status=pending")
    expect(html).toContain(">Status<")
    expect(html).toContain('value="pending"')
  })

  test("offline: no status filter", () => {
    const html = nodes(summary(OFFLINE), "#/nodes?status=pending")
    expect(html).not.toContain(">Status<")
    expect(html).not.toContain('value="pending"')
  })
})

describe("the one-time code of the URL serve opens (authorizeWithCode)", () => {
  /** a devframe client: status changes emit "connection:status"; codes it exchanges */
  function client(status: string, accepts: boolean) {
    const listeners = new Set<() => void>()
    const fake = {
      status,
      isTrusted: status === "connected",
      exchanged: [] as string[],
      events: {
        on: (_: string, listener: () => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      requestTrustWithCode: async (code: string) => {
        fake.exchanged.push(code)
        return accepts
      },
      set(next: string) {
        fake.status = next
        for (const listener of listeners) listener()
      },
    }
    return fake
  }
  const authorize = (fake: ReturnType<typeof client>, code: string) =>
    authorizeWithCode(fake as unknown as Parameters<typeof authorizeWithCode>[0], code)

  test("exchanges it once the stored token was refused (not before: the form would show)", async () => {
    const fake = client("connecting", true)
    const done = authorize(fake, "123456")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.exchanged).toEqual([])
    fake.set("unauthorized")
    expect(await done).toBe(true)
    expect(fake.exchanged).toEqual(["123456"])
  })

  test("not when the stored token is trusted; false for a refused code", async () => {
    const trusted = client("connected", true)
    expect(await authorize(trusted, "1")).toBe(true)
    expect(trusted.exchanged).toEqual([])
    const refused = client("unauthorized", false)
    expect(await authorize(refused, "2")).toBe(false)
    const gone = client("connecting", true)
    const done = authorize(gone, "3")
    gone.set("disconnected")
    expect(await done).toBe(false)
    expect(gone.exchanged).toEqual([])
  })
})
