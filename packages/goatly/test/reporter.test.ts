import path from "node:path"
import { performance } from "node:perf_hooks"
import { PassThrough, Writable } from "node:stream"
import { pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"
import { afterEach, describe, expect, it, vi } from "vitest"
import winston from "winston"
import pino from "pino"
import { reporter, REPORTER_BRIDGE_ENV } from "../src/node/reporter"
import { BOOTSTRAP_PHASES } from "../src/node/bootstrap"
import {
  BUILD_SEGMENTS,
  busyText,
  pageDataText,
  guardText,
  pipelineParts,
  SegmentClock,
  workNote,
} from "../src/node/build/timing-breakdown"
import {
  activityEndText,
  consoleTransport,
  formatRate,
  formatTimingBreakdown,
  jsonTransport,
  layoutBars,
  loggerTransport,
  type ActivityInfo,
  type LogEntry,
  type ReporterTransport,
} from "../src/node/reporter-transports"

function capture() {
  const entries: LogEntry[] = []
  const events: Array<{ kind: string; activity: ActivityInfo }> = []
  const transport: ReporterTransport = {
    log: (entry) => entries.push(entry),
    activityStart: (activity) => events.push({ kind: "start", activity }),
    activityUpdate: (activity) => events.push({ kind: "update", activity }),
    activityEnd: (activity) => events.push({ kind: "end", activity }),
  }
  return { entries, events, transport }
}

function memoryStream() {
  let data = ""
  const stream = new Writable({
    write(chunk, _enc, done) {
      data += String(chunk)
      done()
    },
  })
  return { stream, text: () => data }
}

const original = reporter.getTransports()
const originalState = { silent: reporter.silent, verbose: reporter.isVerbose }
afterEach(() => {
  reporter.setTransports(original)
  reporter.transportSource = "default"
  reporter.silent = originalState.silent
  reporter.setVerbose(originalState.verbose)
  reporter.throwOnPanic = false
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("reporter transports", () => {
  it("sends log entries with structured errors to the transports", () => {
    const { entries, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    reporter.info("hello")
    reporter.warn(reporter.format.red("colored"))
    reporter.verbose("hidden")
    reporter.setVerbose(true)
    reporter.verbose("shown")
    reporter.error(
      { id: "85925", context: { sourceMessage: "query failed" }, filePath: "/src/a.js" },
      new Error("boom"),
    )
    expect(entries.map((e) => [e.level, e.text.split("\n")[0]])).toEqual([
      ["info", "hello"],
      ["warn", "colored"],
      ["verbose", "shown"],
      ["error", "query failed"],
    ])
    const error = entries[3]!.error!
    expect(error).toMatchObject({
      id: "85925",
      filePath: "/src/a.js",
      message: "boom",
      name: "Error",
    })
    expect(error.stack).toContain("boom")
    expect(entries[3]!.text).toContain("File: /src/a.js")
    expect(typeof entries[0]!.timestamp).toBe("number")
  })

  it("reports activities and progress", () => {
    const { entries, events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    const timer = reporter.activityTimer("build schema")
    timer.start()
    timer.setStatus("12 nodes")
    timer.end()
    timer.end() // once
    const progress = reporter.createProgress("run queries", 3)
    progress.start()
    progress.tick()
    progress.tick(2)
    progress.end()
    expect(entries).toEqual([])
    const ends = events.filter((e) => e.kind === "end").map((e) => e.activity)
    expect(ends).toMatchObject([
      { text: "build schema", type: "spinner", status: "12 nodes", outcome: "success" },
      { text: "run queries", type: "progress", current: 3, total: 3, outcome: "success" },
    ])
    expect(events.filter((e) => e.kind === "start")).toHaveLength(2)
    expect(new Set(events.map((e) => e.activity.id)).size).toBe(2)
  })

  it("reports the parts of an ended activity, printed below it", () => {
    const { events, transport } = capture()
    const out = memoryStream()
    reporter.silent = false
    reporter.setTransports([
      transport,
      consoleTransport({ stdout: out.stream, colors: false, silent: false }),
    ])
    // (the step takes 2 s)
    let now = 1000
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now)
    const progress = reporter.createProgress("query and render", 4)
    progress.start()
    progress.tick(4)
    now += 2000
    progress.end()
    clock.mockRestore()
    reporter.activityParts(progress, [
      { text: "start workers", elapsed: 0.5, status: "2 workers" },
      { text: "run queries", elapsed: 1, current: 4, total: 4, status: "0.900s worker time" },
      // overlaps the queries
      { text: "render", elapsed: 1, offset: 1 },
    ])
    const ends = events.filter((e) => e.kind === "end").map((e) => e.activity)
    const parentId = ends[0]!.id
    expect(ends.slice(1)).toEqual([
      {
        id: expect.any(String),
        text: "start workers",
        type: "spinner",
        status: "2 workers",
        elapsed: 0.5,
        outcome: "success",
        parentId,
        share: 0.25,
        span: [0, 0.25],
      },
      {
        id: expect.any(String),
        text: "run queries",
        type: "progress",
        status: "0.900s worker time",
        current: 4,
        total: 4,
        elapsed: 1,
        outcome: "success",
        parentId,
        share: 0.5,
        span: [0.25, 0.75],
      },
      {
        id: expect.any(String),
        text: "render",
        type: "spinner",
        elapsed: 1,
        outcome: "success",
        parentId,
        share: 0.5,
        span: [0.5, 1],
        lastPart: true,
      },
    ])
    expect(new Set(ends.map((e) => e.id)).size).toBe(4)
    const lines = out.text().split("\n")
    expect(lines[0]).toBe("success query and render - 2.000s - 4/4 2/s")
    // a tree below the parent: each part's bar on the parent's timeline, its time and share
    expect(lines.slice(1)).toEqual([
      "        ├─ █████--------------- start workers - 0.500s (25%) - 2 workers",
      "        ├─ -----██████████----- run queries - 1.000s (50%) - 4/4 4/s - 0.900s worker time",
      "        └─ ----------██████████ render - 1.000s (50%)",
      "",
    ])
    expect(activityEndText({ ...ends[1]!, share: 0.25 })).toBe(
      "start workers - 0.500s (25%) - 2 workers",
    )
  })

  it("turns activity ends into success entries for transports without activityEnd", () => {
    const entries: LogEntry[] = []
    reporter.silent = false
    reporter.setTransports({ log: (e) => entries.push(e) })
    const timer = reporter.activityTimer("load plugins")
    timer.start()
    timer.end()
    expect(entries[0]).toMatchObject({ level: "success", activity: { text: "load plugins" } })
    expect(entries[0]!.text).toMatch(/^load plugins - \d+\.\d{3}s$/)
  })

  it("keeps errors when silent and survives broken transports", () => {
    const { entries, transport } = capture()
    reporter.silent = true
    reporter.setTransports([
      {
        log: () => {
          throw new Error("broken transport")
        },
      },
      transport,
    ])
    const stderr = process.stderr.write
    process.stderr.write = (() => true) as any
    try {
      reporter.info("dropped")
      reporter.error("kept")
    } finally {
      process.stderr.write = stderr
    }
    expect(entries.map((e) => e.text)).toEqual(["kept"])
  })

  it("throws on panic when asked to and validates transports", () => {
    const { entries, transport } = capture()
    reporter.setTransports(transport)
    reporter.throwOnPanic = true
    expect(() => reporter.panic("fatal")).toThrow("fatal")
    expect(entries[0]).toMatchObject({ level: "error", text: "fatal" })
    expect(() => reporter.setTransports({} as any)).toThrow(/log\(entry\)/)
  })

  it("prints like Gatsby with the console transport", () => {
    const out = memoryStream()
    const err = memoryStream()
    const console = consoleTransport({
      stdout: out.stream,
      stderr: err.stream,
      colors: false,
      silent: false,
    })
    console.log({ level: "success", text: "done", timestamp: 0 })
    console.log({ level: "log", text: "plain", timestamp: 0 })
    console.log({
      level: "error",
      text: "bad",
      timestamp: 0,
      error: { stack: "Error: bad\n    at x (y.js:1:1)" },
    })
    expect(out.text()).toBe("success done\nplain\n")
    expect(err.text()).toBe("error bad\n\n    at x (y.js:1:1)\n")
  })

  it("writes JSON lines", () => {
    const out = memoryStream()
    const json = jsonTransport({ stream: out.stream })
    json.log({ level: "info", text: "hi", timestamp: 1 })
    json.activityEnd!({ id: "1", text: "x", type: "spinner", elapsed: 1.5, outcome: "success" })
    const lines = out
      .text()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(lines[0]).toEqual({ type: "log", level: "info", text: "hi", timestamp: 1 })
    expect(lines[1]).toMatchObject({ type: "activityEnd", activity: { text: "x", elapsed: 1.5 } })
  })
})

describe("timing breakdown", () => {
  const segments = [
    { key: "a", label: "bootstrap", ms: 3000 },
    { key: "b", label: "queries", ms: 1000 },
    { key: "c", label: "idle", ms: 0 },
  ]

  it("draws the segments as a Gantt chart, one row each", () => {
    expect(formatTimingBreakdown(segments, { width: 8, title: "Build" }).split("\n")).toEqual([
      "Build",
      "        ├─ bootstrap  3.000s  75%  ██████--",
      "        ├─ queries    1.000s  25%  ------██",
      "        └─ idle       0.000s   0%  --------",
    ])
    // each bar starts where the previous one ended
    const thirds = formatTimingBreakdown(
      [1, 1, 1].map((ms, i) => ({ key: `${i}`, label: `${i}`, ms })),
      { width: 9 },
    )
      .split("\n")
      .slice(1)
      .map((l) => l.split("  ").at(-1))
    expect(thirds).toEqual(["███------", "---███---", "------███"])
    // a little time is not nothing: a cell and "<1%"
    const tiny = formatTimingBreakdown(
      [
        { key: "a", label: "a", ms: 999 },
        { key: "b", label: "b", ms: 1 },
      ],
      { width: 4 },
    ).split("\n")
    // (b ran after a: it gets a cell of its own, not one of a's)
    expect(tiny.slice(1)).toEqual([
      "        ├─ a  0.999s  100%  ███-",
      "        └─ b  0.001s   <1%  ---█",
    ])
    expect(formatTimingBreakdown([], { width: 4 })).toBe("timing breakdown")
  })

  it("overlaps only the segments that ran at the same time", () => {
    const overlapping = formatTimingBreakdown(
      [
        { key: "w", label: "workers", ms: 1000, spans: [[0, 1000]] },
        { key: "q", label: "queries", ms: 6000, spans: [[1000, 7000]] },
        // alongside the queries, a little longer
        { key: "h", label: "html", ms: 4000, spans: [[4000, 8000]] },
        // (ran twice)
        {
          key: "f",
          label: "finalize",
          ms: 2000,
          spans: [
            [8000, 9000],
            [9000, 10000],
          ],
        },
      ],
      { width: 10 },
    ).split("\n")
    expect(overlapping.slice(1)).toEqual([
      "        ├─ workers   1.000s  10%  █---------",
      "        ├─ queries   6.000s  60%  -██████---",
      "        ├─ html      4.000s  40%  ----████--",
      "        └─ finalize  2.000s  20%  --------██",
    ])
    const twice = formatTimingBreakdown(
      [
        {
          key: "q",
          label: "q",
          ms: 4000,
          spans: [
            [0, 2000],
            [6000, 8000],
          ],
        },
        { key: "h", label: "h", ms: 4000, spans: [[2000, 6000]] },
      ],
      { width: 8 },
    ).split("\n")
    expect(twice.slice(1)).toEqual([
      "        ├─ q  4.000s  50%  ██----██",
      "        └─ h  4.000s  50%  --████--",
    ])
  })

  it("lays out bars so that only spans that overlap in time share cells", () => {
    // short sequential spans: a cell each, one after another (not rounded into the same cell)
    expect(layoutBars([[[0, 0.01]], [[0.01, 0.02]], [[0.02, 1]]], 10)).toEqual([
      [[0, 1]],
      [[1, 2]],
      [[2, 10]],
    ])
    // at the end of the timeline: the earlier ones make room
    expect(layoutBars([[[0, 0.98]], [[0.98, 0.99]], [[0.99, 1]]], 10)).toEqual([
      [[0, 8]],
      [[8, 9]],
      [[9, 10]],
    ])
    // overlapping spans share cells, also a short one inside a long one
    expect(layoutBars([[[0, 1]], [[0.5, 0.51]]], 10)).toEqual([[[0, 10]], [[5, 6]]])
    // no time: no cell
    expect(layoutBars([[[0.5, 0.5]], []], 10)).toEqual([[[5, 5]], []])
  })

  it("is a log entry with the segments, drawn below its line by the console transport", () => {
    const { entries, transport } = capture()
    const out = memoryStream()
    reporter.silent = false
    reporter.setTransports([
      transport,
      consoleTransport({ stdout: out.stream, colors: false, silent: false }),
    ])
    reporter.timingBreakdown("Done building", segments, "success")
    expect(entries[0]).toMatchObject({
      level: "success",
      breakdown: { title: "Done building", segments },
    })
    expect(entries[0]!.text.split("\n")[0]).toBe("Done building")
    const lines = out.text().split("\n")
    expect(lines[0]).toBe("success Done building")
    expect(lines[1]).toMatch(/^ {8}├─ bootstrap {2}3\.000s {2}75% {2}█{30}-{10}$/)
    expect(lines[3]).toMatch(/^ {8}└─ idle {7}0\.000s {3}0% {2}-{40}$/)
    expect(lines).toHaveLength(5)
  })

  it("splits the build's time into the predefined segments without gaps", () => {
    const clock = new SegmentClock(100)
    clock.until("config", 150)
    clock.until("pageQueries", 170)
    clock.until("bundle", 160) // earlier than the last checkpoint: nothing to wait for
    clock.until("render", 200)
    clock.until("finalize", 210)
    const totals = clock.totals()
    expect(totals).toEqual({
      config: 50,
      cache: 0,
      preBootstrap: 0,
      schemaCustomization: 0,
      sourcing: 0,
      schema: 0,
      createPages: 0,
      extractQueries: 0,
      postBootstrap: 0,
      staticQueries: 0,
      queryWorkers: 0,
      pageQueries: 20,
      bundle: 0,
      render: 30,
      postBuild: 0,
      finalize: 10,
    })
    expect(Object.values(totals).reduce((a, b) => a + b, 0)).toBe(110)
    // (the page queries and the HTML: one row)
    expect(clock.segments().map((s) => s.key)).toEqual(
      BUILD_SEGMENTS.flatMap((s) =>
        s.key === "pageQueries" ? ["queriesAndRender"] : s.key === "render" ? [] : [s.key],
      ),
    )
    // (with the time they waited for the bundles in between: none)
    expect(clock.segments().find((s) => s.key === "queriesAndRender")).toMatchObject({
      ms: 50,
      spans: [[50, 100]],
    })
  })

  it("has a segment for each phase of the bootstrap, before the build's own", () => {
    const keys = BUILD_SEGMENTS.map((s) => s.key as string)
    expect(keys.slice(0, BOOTSTRAP_PHASES.length)).toEqual([...BOOTSTRAP_PHASES])
  })

  it("lets a segment begin alongside the previous one", () => {
    const clock = new SegmentClock(0)
    clock.until("queryWorkers", 10)
    clock.until("pageQueries", 70)
    // rendering began at 40, while the queries ran
    clock.until("render", 80, 40)
    // (never before the start)
    clock.until("finalize", 90, -5)
    const spans = Object.fromEntries(clock.segments().map((s) => [s.key, s.spans]))
    expect(spans).toMatchObject({
      queryWorkers: [[0, 10]],
      // (the queries and the HTML: one row)
      queriesAndRender: [[10, 80]],
      finalize: [[0, 90]],
    })
    expect(clock.totals()).toMatchObject({ pageQueries: 60, render: 40 })
  })

  it("shows the page queries and the HTML as one row, with the CPU time of each", () => {
    const clock = new SegmentClock(0)
    clock.until("queryWorkers", 10)
    clock.until("pageQueries", 70)
    clock.until("bundle", 75)
    // rendering began at 40, while the queries ran
    clock.until("render", 100, 40)
    clock.note(
      "queriesAndRender",
      workNote({
        query: { ms: 20_049, start: 0, end: 1, cpuMs: 16_822 },
        render: { ms: 3_802, start: 0, end: 1, cpuMs: 2_509 },
        renderPageData: { files: 5, background: 0, ms: 426, cpuMs: 66 },
        pageData: { files: 5, background: 0, ms: 426, cpuMs: 66 },
      }),
    )
    // (the totals stay per segment)
    expect(clock.totals()).toMatchObject({ pageQueries: 60, bundle: 5, render: 60 })
    const rows = clock.segments()
    expect(rows.map((r) => r.key)).not.toContain("pageQueries")
    expect(rows.map((r) => r.key)).not.toContain("render")
    // (in the place of the page queries; its time: when either ran)
    const at = rows.findIndex((r) => r.key === "queriesAndRender")
    expect(rows[at - 1]!.key).toBe("queryWorkers")
    expect(rows[at + 1]!.key).toBe("bundle")
    expect(rows[at]).toEqual({
      key: "queriesAndRender",
      label: "run page queries and build static HTML",
      ms: 90,
      spans: [[10, 100]],
      note: "CPU: queries 16.822s, HTML 2.443s, page-data.json 0.066s",
    })
    // the console transport: the note after the bar
    const text = formatTimingBreakdown(rows, { width: 10 })
    expect(text).toMatch(
      /run page queries and build static HTML .* {2}CPU: queries 16\.822s, HTML 2\.443s, page-data\.json 0\.066s$/m,
    )
  })

  it("says what the threads' CPU time went to", () => {
    expect(workNote({})).toBe("")
    // the main thread's render step: only the page-data.json files are measured
    expect(workNote({ pageData: { files: 3, background: 0, ms: 4, cpuMs: 1 } })).toBe(
      "CPU: page-data.json 0.001s",
    )
    // (Bun: no CPU time per thread – the busy times)
    expect(
      workNote({
        query: { ms: 2_000, start: 0, end: 1 },
        render: { ms: 1_000, start: 0, end: 1 },
        renderPageData: { files: 3, background: 0, ms: 200 },
        pageData: { files: 3, background: 0, ms: 200 },
      }),
    ).toBe("busy: queries 2.000s, HTML 0.800s, page-data.json 0.200s")
  })

  it("shows a rough average speed", () => {
    expect(formatRate(1000, 7.04)).toBe("142/s")
    expect(formatRate(8, 0.944)).toBe("8.5/s")
    expect(formatRate(3, 6.4)).toBe("0.47/s")
    expect(formatRate(0, 1)).toBe("")
    expect(formatRate(5, 0)).toBe("")
  })

  it("splits the pipelined worker step into parts that add up to it", () => {
    const span = (start: number, end: number, ms: number) => ({ start, end, ms })
    const base = {
      start: 1000,
      end: 3000,
      persistMs: 200,
      workers: 2,
      queries: 1,
      rendered: 5,
      skipped: 2,
    }
    // rendering overlaps the queries
    const overlapping = pipelineParts({
      ...base,
      timings: {
        ready: 1500,
        query: span(1500, 2000, 900),
        render: span(1800, 2900, 1500),
        handled: 0,
        renderJob: 1700,
      },
    })
    expect(overlapping).toEqual([
      { text: "persist data for the query workers", elapsed: 0.2 },
      { text: "start query workers", elapsed: 0.3, status: "2 workers" },
      {
        text: "run page queries",
        elapsed: 0.5,
        status: "1 query, 2/s, workers busy 0.900s in total",
      },
      {
        // the whole time it ran, overlapping the queries
        text: "build static HTML for pages",
        elapsed: 1.2,
        offset: 0.8,
        status:
          "5 pages, 4.5/s, 2 unchanged, 0.200s alongside the queries, 1.000s after them, workers busy 1.500s in total",
      },
    ])
    // the queries finished before the bundles: the wait is a part of its own
    const waiting = pipelineParts({
      ...base,
      timings: {
        ready: 1500,
        query: span(1500, 2000, 900),
        render: span(2400, 3000, 1000),
        handled: 2000,
        renderJob: 2400,
      },
    })
    expect(waiting.map((p) => [p.text, p.elapsed, p.offset])).toEqual([
      ["persist data for the query workers", 0.2, undefined],
      ["start query workers", 0.3, undefined],
      ["run page queries", 0.5, undefined],
      ["wait for the JavaScript bundles", 0.4, undefined],
      ["build static HTML for pages", 0.6, 1.4],
    ])
    // (no overlap: nothing about it in the status)
    expect(waiting.at(-1)!.status).not.toContain("alongside")
    // a first page recorded a little before the bundles arrived (clocks of the threads): the
    // HTML still begins after the wait, so that only the queries overlap it
    const early = pipelineParts({
      ...base,
      timings: {
        ready: 1500,
        query: span(1500, 2000, 900),
        render: span(2390, 3000, 1000),
        handled: 2000,
        renderJob: 2400,
      },
    })
    expect(early.at(-1)).toMatchObject({ elapsed: 0.6, offset: 1.4 })
  })

  it("says where the workers' time went when it was not the work itself", () => {
    const span = (ms: number, gcMs?: number, cpuMs?: number) => ({
      start: 0,
      end: ms,
      ms,
      gcMs,
      cpuMs,
    })
    expect(busyText(span(481_633))).toBe("workers busy 481.633s in total")
    // garbage collection from 10% of the time (and a second)
    expect(busyText(span(233_699, 114_458))).toBe(
      "workers busy 233.699s in total, 114.458s of it collecting garbage",
    )
    expect(busyText(span(20_000, 1_900))).toBe("workers busy 20.000s in total")
    expect(busyText(span(2_000, 900))).toBe("workers busy 2.000s in total")
    // the CPU time, where it is measured
    expect(busyText(span(481_633, 20_000, 190_214))).toBe(
      "workers busy 481.633s in total, 190.214s of it on a CPU",
    )
    expect(busyText(span(1_500, 0, 600))).toBe(
      "workers busy 1.500s in total, 0.600s of it on a CPU",
    )
    // in the parts of the step
    const parts = pipelineParts({
      start: 1000,
      end: 3000,
      persistMs: 200,
      workers: 2,
      queries: 1,
      rendered: 5,
      skipped: 0,
      timings: {
        ready: 1500,
        query: { start: 1500, end: 2000, ms: 9000, gcMs: 4000, cpuMs: 8500 },
        render: { start: 2000, end: 2900, ms: 15_000, gcMs: 0, cpuMs: 3000 },
        handled: 0,
        renderJob: 1700,
      },
    })
    expect(parts[2]!.status).toBe(
      "1 query, 2/s, workers busy 9.000s in total, 4.000s of it collecting garbage, 8.500s of it on a CPU",
    )
    expect(parts[3]!.status).toBe(
      "5 pages, 5.6/s, workers busy 15.000s in total, 3.000s of it on a CPU",
    )
    expect(parts).toHaveLength(4)
    // the page-data.json files: written between the pages, in the HTML's time – its busy and CPU
    // time are without them
    const withPageData = pipelineParts({
      start: 1000,
      end: 3000,
      persistMs: 200,
      workers: 2,
      queries: 1,
      rendered: 5,
      skipped: 0,
      timings: {
        ready: 1500,
        query: { start: 1500, end: 2000, ms: 9000, gcMs: 0, cpuMs: 8500 },
        render: { start: 2000, end: 2900, ms: 15_000, gcMs: 0, cpuMs: 12_000 },
        pageData: { files: 5, background: 2, ms: 4_000, cpuMs: 1_500 },
        handled: 0,
        renderJob: 1700,
      },
    })
    expect(withPageData.slice(3)).toEqual([
      {
        text: "build static HTML for pages",
        elapsed: 1,
        offset: 1,
        status: "5 pages, 5.6/s, workers busy 11.000s in total, 10.500s of it on a CPU",
      },
      {
        text: "write page-data.json files",
        elapsed: 1,
        offset: 1,
        status: "5 files, 2 in the background, workers busy 4.000s in total, 1.500s of it on a CPU",
      },
    ])
  })

  it("says what writing page-data.json took in the main thread's render step", () => {
    expect(pageDataText({ files: 0, background: 0, ms: 0 })).toBe("")
    expect(pageDataText({ files: 3, background: 0, ms: 3_210, cpuMs: 1_020 })).toBe(
      "page-data.json 3.210s (1.020s on a CPU)",
    )
    // (Bun: no CPU time per thread)
    expect(pageDataText({ files: 3, background: 0, ms: 3_210 })).toBe("page-data.json 3.210s")
  })

  it("says what the workers' heap guards did", () => {
    expect(guardText(undefined)).toBe("")
    expect(guardText({ ms: 0, releases: 0 })).toBe("")
    expect(guardText({ ms: 400, releases: 0 })).toBe("")
    // (the time of all forced collections, also of those after which the caches stayed)
    expect(guardText({ ms: 29_702, releases: 38 })).toBe(
      "caches dropped 38 times for memory, 29.702s of forced garbage collection",
    )
    expect(guardText({ ms: 245, releases: 1 })).toBe("caches dropped 1 time for memory")
    expect(guardText({ ms: 2_500, releases: 0 })).toBe("2.500s of forced garbage collection")
  })
})

describe("logger transport", () => {
  it("works with winston (message first)", () => {
    const stream = new PassThrough()
    const lines: any[] = []
    stream.on("data", (d) =>
      lines.push(
        ...String(d)
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l)),
      ),
    )
    const logger = winston.createLogger({
      level: "debug",
      format: winston.format.json(),
      transports: [new winston.transports.Stream({ stream })],
    })
    const transport = loggerTransport(logger as any)
    transport.log({ level: "info", text: "hello", timestamp: 0 })
    transport.log({ level: "verbose", text: "details", timestamp: 0 })
    transport.log({ level: "error", text: "bad", timestamp: 0, error: { id: "123" } })
    transport.activityEnd!({
      id: "1",
      text: "build schema",
      type: "spinner",
      elapsed: 0.5,
      outcome: "success",
    })
    expect(lines).toEqual([
      { level: "info", message: "hello" },
      { level: "verbose", message: "details" },
      { level: "error", message: "bad", error: { id: "123" } },
      expect.objectContaining({ level: "info", message: "build schema - 0.500s" }),
    ])
  })

  it("works with pino (object first, detected)", async () => {
    const lines: any[] = []
    const stream = new Writable({
      write(chunk, _enc, done) {
        lines.push(JSON.parse(String(chunk)))
        done()
      },
    })
    const logger = pino({ level: "debug", base: undefined, timestamp: false }, stream)
    const transport = loggerTransport(logger as any)
    transport.log({ level: "warn", text: "careful", timestamp: 0 })
    transport.log({ level: "verbose", text: "details", timestamp: 0 })
    transport.log({ level: "error", text: "bad", timestamp: 0, error: { id: "9" } })
    expect(lines).toEqual([
      { level: 40, msg: "careful" },
      { level: 20, msg: "details" },
      { level: 50, msg: "bad", error: { id: "9" } },
    ])
  })

  it("works with console-like loggers", () => {
    const calls: unknown[][] = []
    const logger = {
      error: (...a: unknown[]) => calls.push(["error", ...a]),
      warn: (...a: unknown[]) => calls.push(["warn", ...a]),
      info: (...a: unknown[]) => calls.push(["info", ...a]),
      debug: (...a: unknown[]) => calls.push(["debug", ...a]),
    }
    const transport = loggerTransport(logger)
    transport.log({ level: "success", text: "ok", timestamp: 0 })
    transport.log({ level: "verbose", text: "v", timestamp: 0, threadId: 2 })
    expect(calls).toEqual([
      ["info", "ok"],
      ["debug", "v", { threadId: 2 }],
    ])
  })
})

describe("worker threads", () => {
  it("forward their output to the main thread's transports", async () => {
    const { entries, events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    reporter.receiveWorkerOutput()
    const reporterModule = path.resolve(import.meta.dirname, "../dist/node/reporter.js")
    const worker = new Worker(
      `import(${JSON.stringify(pathToFileURL(reporterModule).href)}).then(({ reporter }) => {
        reporter.info("from worker")
        reporter.verbose("worker details")
        reporter.error({ id: "1", context: { sourceMessage: "worker error" } })
        const t = reporter.activityTimer("worker activity"); t.start(); t.end()
      })`,
      { eval: true, env: { ...process.env, ...REPORTER_BRIDGE_ENV } },
    )
    const workerThreadId = worker.threadId
    await new Promise((resolve) => worker.once("exit", resolve))
    await expect.poll(() => events.filter((e) => e.kind === "end").length).toBe(1)
    // verbose output of workers follows the main thread's setting (off)
    expect(entries.map((e) => [e.level, e.text])).toEqual([
      ["info", "from worker"],
      ["error", "worker error"],
    ])
    expect(entries[0]!.threadId).toBe(workerThreadId)
    expect(events.find((e) => e.kind === "end")!.activity.text).toBe("worker activity")
  })
})

describe("progress lines", () => {
  /** fake timers and a fake performance.now() */
  function fakeClock() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    let now = 10_000
    vi.spyOn(performance, "now").mockImplementation(() => now)
    return {
      /** time passes, timers run */
      advance(ms: number) {
        for (let t = 0; t < ms; t += 100) {
          now += 100
          vi.advanceTimersByTime(100)
        }
      },
      /** time passes, timers cannot run (event loop busy with promise jobs) */
      stall(ms: number) {
        now += ms
      },
    }
  }
  const lines = (entries: LogEntry[]) =>
    entries.filter((e) => e.text.includes(" - running for ")).map((e) => e.text)

  it("are logged for long-running activities, less often the longer they run", () => {
    const clock = fakeClock()
    const { entries, transport } = capture()
    const out = memoryStream()
    reporter.silent = false
    reporter.setTransports([
      transport,
      consoleTransport({ stdout: out.stream, colors: false, silent: false }),
    ])
    const progress = reporter.createProgress("run page queries", 100)
    progress.start()
    progress.tick(37)
    progress.setStatus("3 workers")
    clock.advance(4900)
    expect(lines(entries)).toEqual([])
    clock.advance(100)
    expect(out.text()).toBe("info run page queries - running for 5s - 37/100 37% - 3 workers\n")
    clock.advance(59_000)
    expect(lines(entries).map((l) => Number(/running for (\d+)s/.exec(l)![1]))).toEqual([
      5, 10, 15, 20, 27, 36, 48, 64,
    ])
    progress.end()
    expect(vi.getTimerCount()).toBe(0)
    clock.advance(60_000)
    expect(lines(entries)).toHaveLength(8)
  })

  it("are also logged while timers cannot run (busy event loop)", () => {
    const clock = fakeClock()
    const { entries, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    const progress = reporter.createProgress("run page queries", 1000)
    progress.start()
    for (let i = 0; i < 300; i++) {
      clock.stall(20)
      progress.tick()
    }
    progress.end()
    expect(lines(entries)).toEqual(["run page queries - running for 5s - 251/1000 25%"])
  })

  it("are not logged for phantom activities; the timer runs while activities run", () => {
    const clock = fakeClock()
    const { entries, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    reporter.phantomActivity("hidden").start()
    expect(vi.getTimerCount()).toBe(0)
    const timer = reporter.activityTimer("spin")
    timer.start()
    expect(vi.getTimerCount()).toBe(1)
    clock.advance(6000)
    timer.end()
    expect(vi.getTimerCount()).toBe(0)
    expect(lines(entries)).toEqual(["spin - running for 5s"])
  })

  it("end with an activity that ends as failed", () => {
    const clock = fakeClock()
    const { entries, events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    const timer = reporter.activityTimer("refreshing data")
    timer.start()
    reporter.endActivity(timer, "failed")
    clock.advance(6000)
    expect(events.at(-1)).toMatchObject({ kind: "end", activity: { outcome: "failed" } })
    expect(lines(entries)).toEqual([])
  })
})
