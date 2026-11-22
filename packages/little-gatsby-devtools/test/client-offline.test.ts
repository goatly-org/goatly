import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test } from "vitest"
import type { SourceInfo, Summary } from "../src/protocol"
import { PanelContext } from "../src/client/context"
import { NodesView } from "../src/client/nodes"
import { OverviewView } from "../src/client/overview"
import { parseHash } from "../src/client/router"
import { offlineLines, offlineSource, storeTitle, type OfflineSource } from "../src/client/source"

// the panel's offline view (Summary.source): helpers, and the views rendered to HTML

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

describe("offline source helpers", () => {
  test("offlineSource: only an offline summary", () => {
    expect(offlineSource(undefined)).toBeNull()
    expect(offlineSource(summary({ mode: "live" }))).toBeNull()
    expect(offlineSource(summary(OFFLINE))).toBe(OFFLINE)
  })

  test("storeTitle: develop, a store dir, an archive", () => {
    expect(storeTitle(null)).toBe("the datastore of this develop process")
    expect(storeTitle(OFFLINE)).toBe("the store saved at /sites/blog/.cache/data/datastore")
    expect(
      storeTitle({ ...OFFLINE, archive: "/x/cache.tgz", location: "/tmp/lg-devtools-1" }),
    ).toBe("the store saved in /x/cache.tgz (read from a temporary copy at /tmp/lg-devtools-1)")
  })

  test("offlineLines: an archive given on the command line", () => {
    expect(
      offlineLines({ ...OFFLINE, input: "/x/c.tgz", archive: "/x/c.tgz", location: "/tmp/l/d" }),
    ).toEqual(["Read from a temporary copy: /tmp/l/d"])
  })

  test("offlineLines: none for a clean, persisted store", () => {
    expect(offlineLines(OFFLINE)).toEqual([])
    // unknown is not a warning
    expect(offlineLines({ ...OFFLINE, buildPersisted: null, unpersistedBytes: null })).toEqual([])
  })

  test("offlineLines: each line when it applies, notes last", () => {
    const lines = offlineLines({
      ...OFFLINE,
      archive: "/x/cache.tgz",
      location: "/tmp/lg-devtools-1/datastore",
      unpersistedBytes: 3 * 1024,
      buildPersisted: false,
      notes: ["two stores found, opened the newer"],
    })
    expect(lines).toEqual([
      "Extracted from /x/cache.tgz to a temporary copy: /tmp/lg-devtools-1/datastore",
      "3.00 KiB past the persisted length: a run wrote without persisting (crashed or still running); they are not shown.",
      "The last build did not finish persisting.",
      "two stores found, opened the newer",
    ])
  })
})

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
        writerVersion: null,
        unpersistedBytes: 10,
        buildPersisted: false,
        notes: ["a <note>"],
      }),
    )
    expect(html).not.toContain("Writer:")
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
