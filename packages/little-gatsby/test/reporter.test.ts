import path from "node:path"
import { performance } from "node:perf_hooks"
import { PassThrough, Writable } from "node:stream"
import { BroadcastChannel, Worker } from "node:worker_threads"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import winston from "winston"
import pino from "pino"
import {
  endActivitiesOnError,
  progressIntervalFromEnv,
  reporter,
  REPORTER_BRIDGE_ENV,
} from "../src/node/reporter"
import {
  activityRunningText,
  consoleTransport,
  jsonTransport,
  loggerTransport,
  type ActivityInfo,
  type LogEntry,
  type ReporterTransport,
} from "../src/node/reporter-transports"

function capture() {
  const entries: LogEntry[] = []
  const events: Array<{ kind: string; activity: ActivityInfo }> = []
  const heartbeats: ActivityInfo[][] = []
  const transport: ReporterTransport = {
    log: (entry) => entries.push(entry),
    activityStart: (activity) => events.push({ kind: "start", activity }),
    activityUpdate: (activity) => events.push({ kind: "update", activity }),
    activityEnd: (activity) => events.push({ kind: "end", activity }),
    heartbeat: (activities) => heartbeats.push(activities),
  }
  return { entries, events, heartbeats, transport }
}

/** fake timers and a fake performance.now() */
function fakeClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
  let now = 10_000
  vi.spyOn(performance, "now").mockImplementation(() => now)
  return {
    /** time passes, timers run (100 ms steps) */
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
// every activity a test opened is ended after it (also when the test failed): the registry of
// running activities is shared
const factories = ["activityTimer", "createProgress", "phantomActivity"] as const
beforeEach(() => {
  for (const name of factories) vi.spyOn(reporter, name)
})
afterEach(() => {
  for (const name of factories)
    for (const result of vi.mocked(reporter[name]).mock.results)
      if (result.type === "return") result.value.end()
  reporter.setTransports(original)
  reporter.transportSource = "default"
  reporter.silent = originalState.silent
  reporter.setVerbose(originalState.verbose)
  reporter.throwOnPanic = false
  reporter.progressInterval = undefined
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
    const progress = reporter.createProgress("query and render", 4)
    progress.start()
    progress.tick(4)
    progress.end()
    reporter.activityParts(progress, [
      { text: "start workers", elapsed: 1.25, status: "2 workers" },
      { text: "run queries", elapsed: 0.5, current: 4, total: 4, status: "0.900s worker time" },
    ])
    const ends = events.filter((e) => e.kind === "end").map((e) => e.activity)
    const parentId = ends[0]!.id
    expect(ends.slice(1)).toEqual([
      {
        id: expect.any(String),
        text: "start workers",
        type: "spinner",
        status: "2 workers",
        elapsed: 1.25,
        outcome: "success",
        parentId,
      },
      {
        id: expect.any(String),
        text: "run queries",
        type: "progress",
        status: "0.900s worker time",
        current: 4,
        total: 4,
        elapsed: 0.5,
        outcome: "success",
        parentId,
      },
    ])
    expect(new Set(ends.map((e) => e.id)).size).toBe(3)
    const lines = out.text().split("\n")
    expect(lines[0]).toMatch(/^success query and render - \d+\.\d{3}s - 4\/4/)
    expect(lines.slice(1)).toEqual([
      "        start workers - 1.250s - 2 workers",
      "        run queries - 0.500s - 4/4 8.00/s - 0.900s worker time",
      "",
    ])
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
      `import(${JSON.stringify(reporterModule)}).then(({ reporter }) => {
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

  it("are forwarded: updates of started activities only, their ends also while silent", async () => {
    const { entries, events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    reporter.receiveWorkerOutput()
    // (what the worker side sends)
    const channel = new BroadcastChannel("little-gatsby:reporter")
    const activity = (id: string, extra: Partial<ActivityInfo> = {}) => ({
      id,
      text: `activity ${id}`,
      type: "spinner",
      elapsed: 0,
      ...extra,
    })
    const post = (kind: string, a: ReturnType<typeof activity>) =>
      channel.postMessage({ kind, activity: a })
    try {
      post("activityUpdate", activity("t9-1", { status: "unknown" }))
      post("activityStart", activity("t9-2"))
      post("activityUpdate", activity("t9-2", { status: "busy" }))
      await expect.poll(() => events.length).toBe(2)
      reporter.silent = true
      post("activityStart", activity("t9-3"))
      post("activityUpdate", activity("t9-3"))
      post("activityEnd", activity("t9-3", { outcome: "success" }))
      post("activityEnd", activity("t9-2", { outcome: "success" }))
      // (errors pass while silent: everything above was handled when it arrives)
      channel.postMessage({ kind: "log", entry: { level: "error", text: "marker", timestamp: 0 } })
      await expect.poll(() => entries.length).toBe(1)
      expect(events.map((e) => [e.kind, e.activity.id, e.activity.status])).toEqual([
        ["start", "t9-2", undefined],
        ["update", "t9-2", "busy"],
        ["end", "t9-2", undefined],
      ])
    } finally {
      channel.close()
    }
  })

  it("send no activity events while silent, and end every activity they started", async () => {
    const { events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    reporter.receiveWorkerOutput()
    const reporterModule = path.resolve(import.meta.dirname, "../dist/node/reporter.js")
    const worker = new Worker(
      `import(${JSON.stringify(reporterModule)}).then(({ reporter }) => {
        reporter.silent = true
        const a = reporter.activityTimer("silent activity"); a.start(); reporter.silent = false; a.end()
        const b = reporter.activityTimer("visible activity"); b.start(); reporter.silent = true; b.end()
        reporter.silent = false
        reporter.info("done")
      })`,
      { eval: true, env: { ...process.env, ...REPORTER_BRIDGE_ENV } },
    )
    await new Promise((resolve) => worker.once("exit", resolve))
    await expect.poll(() => events.filter((e) => e.kind === "end").length).toBe(1)
    expect(events.map((e) => [e.kind, e.activity.text])).toEqual([
      ["start", "visible activity"],
      ["end", "visible activity"],
    ])
    expect(events[0]!.activity.id).toMatch(/^t\d+-/)
  })
})

describe("activity updates", () => {
  const updates = (events: ReturnType<typeof capture>["events"]) =>
    events.filter((e) => e.kind === "update").map((e) => e.activity)

  it("are throttled and always deliver the latest state", () => {
    const clock = fakeClock()
    const { events, transport } = capture()
    reporter.silent = false
    reporter.progressInterval = 0
    reporter.setTransports(transport)
    const progress = reporter.createProgress("work", 100)
    progress.start()
    clock.stall(10)
    progress.tick()
    clock.stall(20)
    progress.tick()
    clock.stall(20)
    progress.tick()
    expect(updates(events)).toEqual([])
    // the trailing edge
    clock.advance(200)
    expect(updates(events).map((a) => a.current)).toEqual([3])
    // after a quiet period: right away
    clock.advance(1000)
    progress.tick()
    expect(updates(events).map((a) => a.current)).toEqual([3, 4])
    clock.stall(50)
    progress.tick()
    const timers = vi.getTimerCount()
    progress.end()
    // the pending trailing update and the progress check
    expect(vi.getTimerCount()).toBe(timers - 2)
    expect(updates(events)).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ kind: "end", activity: { current: 5, total: 100 } })
  })

  it("keep flowing while timers cannot run (busy event loop)", () => {
    const clock = fakeClock()
    const { events, heartbeats, transport } = capture()
    reporter.silent = false
    reporter.progressInterval = 5
    reporter.setTransports(transport)
    const progress = reporter.createProgress("run page queries", 1000)
    progress.start()
    for (let i = 0; i < 300; i++) {
      clock.stall(20)
      progress.tick()
    }
    expect(updates(events).map((a) => a.current)).toEqual(
      Array.from({ length: 30 }, (_, i) => (i + 1) * 10),
    )
    expect(heartbeats).toHaveLength(1)
    expect(heartbeats[0]).toMatchObject([{ current: 250, elapsed: 5 }])
    progress.end()
  })

  it("deduplicate and throttle status changes", () => {
    const clock = fakeClock()
    const { events, transport } = capture()
    reporter.silent = false
    reporter.progressInterval = 0
    reporter.setTransports(transport)
    const timer = reporter.activityTimer("bundle")
    timer.setStatus("preparing")
    timer.start()
    expect(events[0]).toMatchObject({ kind: "start", activity: { status: "preparing" } })
    clock.advance(300)
    timer.setStatus("x")
    timer.setStatus("x")
    expect(updates(events).map((a) => a.status)).toEqual(["x"])
    timer.setStatus("a")
    timer.setStatus("b")
    timer.setStatus("c")
    clock.advance(300)
    expect(updates(events).map((a) => a.status)).toEqual(["x", "c"])
    // (outside the throttle window too)
    timer.setStatus("c")
    clock.advance(300)
    expect(updates(events)).toHaveLength(2)
    timer.end()
    const progress = reporter.createProgress("pages", 0)
    progress.start()
    clock.advance(300)
    progress.total = 10
    expect(updates(events).at(-1)).toMatchObject({ text: "pages", total: 10 })
    const count = updates(events).length
    clock.advance(300)
    progress.total = 10
    progress.updateProgress!(0)
    progress.tick(0)
    clock.advance(300)
    expect(updates(events)).toHaveLength(count)
    progress.end()
  })
})

describe("activity visibility", () => {
  it("activities started while silent send nothing; started ones always end", () => {
    const { events, transport } = capture()
    reporter.setTransports(transport)
    reporter.silent = true
    const quiet = reporter.createProgress("quiet", 2)
    quiet.start()
    quiet.tick()
    reporter.silent = false
    quiet.end()
    const visible = reporter.activityTimer("visible")
    visible.start()
    visible.start()
    reporter.silent = true
    visible.end()
    reporter.silent = false
    visible.start()
    expect(events.map((e) => [e.kind, e.activity.text])).toEqual([
      ["start", "visible"],
      ["end", "visible"],
    ])
  })

  it("end() without start() reports the end only", () => {
    const { events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    reporter.activityTimer("never started").end()
    reporter.phantomActivity("phantom").end()
    reporter.silent = true
    reporter.activityTimer("silent").end()
    expect(events.map((e) => [e.kind, e.activity.text, e.activity.outcome])).toEqual([
      ["end", "never started", "success"],
    ])
  })

  it("ends an activity as failed", () => {
    const { events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    const timer = reporter.activityTimer("refreshing data")
    timer.start()
    reporter.endActivity(timer, "failed")
    timer.end()
    expect(events.map((e) => [e.kind, e.activity.outcome])).toEqual([
      ["start", undefined],
      ["end", "failed"],
    ])
  })

  it("phantom activities are not reported unless they fail", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    const { entries, events, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    const phantom = reporter.phantomActivity("hidden")
    phantom.start()
    phantom.setStatus("busy")
    expect(vi.getTimerCount()).toBe(0)
    phantom.end()
    expect(events).toEqual([])
    reporter.throwOnPanic = true
    const failing = reporter.phantomActivity("hidden too")
    failing.start()
    expect(() => failing.panic("bad")).toThrow("bad")
    expect(events.map((e) => [e.kind, e.activity.text, e.activity.outcome])).toEqual([
      ["end", "hidden too", "failed"],
    ])
    expect(entries).toMatchObject([{ level: "error", text: "bad" }])
  })
})

describe("progress lines (heartbeat)", () => {
  it("reports long-running activities, less often the longer they run", () => {
    const clock = fakeClock()
    const { heartbeats, transport } = capture()
    const out = memoryStream()
    reporter.silent = false
    reporter.progressInterval = 5
    reporter.setTransports([
      transport,
      consoleTransport({ stdout: out.stream, colors: false, silent: false }),
    ])
    const progress = reporter.createProgress("run page queries", 100)
    progress.start()
    progress.tick(37)
    progress.setStatus("3 workers")
    clock.advance(4900)
    expect(heartbeats).toEqual([])
    clock.advance(1000)
    expect(heartbeats).toEqual([
      [
        expect.objectContaining({
          text: "run page queries",
          type: "progress",
          current: 37,
          total: 100,
          status: "3 workers",
          elapsed: 5,
        }),
      ],
    ])
    expect(out.text()).toBe(
      "info run page queries - running for 5s - 37/100 37% 7.40/s - 3 workers\n",
    )
    clock.advance(59_100)
    expect(heartbeats.map(([a]) => Math.round(a!.elapsed))).toEqual([5, 10, 15, 20, 27, 36, 48, 64])
    progress.end()
    expect(out.text().split("\n").at(-2)).toMatch(/^success run page queries - 65\.000s - 37\/100/)
  })

  it("reports several activities in start order, at most 5 lines in one write", () => {
    const clock = fakeClock()
    const { heartbeats, transport } = capture()
    reporter.silent = false
    reporter.progressInterval = 5
    reporter.setTransports(transport)
    const a = reporter.activityTimer("a")
    a.start()
    clock.advance(2000)
    const b = reporter.activityTimer("b")
    b.start()
    clock.advance(8000)
    expect(heartbeats.map((beat) => beat.map((x) => [x.text, x.elapsed]))).toEqual([
      [["a", 5]],
      [["b", 5]],
      [["a", 10]],
    ])
    a.end()
    b.end()
    // due at the same check (one that runs on an update while timers cannot run): in start order
    heartbeats.length = 0
    const c = reporter.createProgress("c", 10)
    c.start()
    clock.stall(300)
    const d = reporter.activityTimer("d")
    d.start()
    clock.stall(5800)
    c.tick()
    expect(heartbeats.map((beat) => beat.map((x) => [x.text, x.elapsed]))).toEqual([
      [
        ["c", 6.1],
        ["d", 5.8],
      ],
    ])
    c.end()
    d.end()

    const writes: string[] = []
    const stream = new Writable({
      write(chunk, _enc, done) {
        writes.push(String(chunk))
        done()
      },
    })
    consoleTransport({ stdout: stream, colors: false, silent: false }).heartbeat!(
      Array.from({ length: 7 }, (_, i) => ({
        id: `${i}`,
        text: `step ${i}`,
        type: "spinner" as const,
        elapsed: 6,
      })),
    )
    expect(writes).toEqual([
      [0, 1, 2, 3, 4].map((i) => `info step ${i} - running for 6s\n`).join("") +
        "info and 2 more activities running\n",
    ])
    const out = memoryStream()
    const six = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `${i}`,
        text: `step ${i}`,
        type: "spinner" as const,
        elapsed: 6,
      }))
    const console5 = consoleTransport({ stdout: out.stream, colors: false, silent: false })
    console5.heartbeat!(six(5))
    expect(out.text().trim().split("\n")).toHaveLength(5)
    console5.heartbeat!(six(6))
    expect(out.text().trim().split("\n").slice(5)).toEqual([
      ...[0, 1, 2, 3, 4].map((i) => `info step ${i} - running for 6s`),
      "info and 1 more activities running",
    ])
  })

  it("can be turned off", () => {
    const clock = fakeClock()
    const { heartbeats, transport } = capture()
    reporter.silent = false
    reporter.progressInterval = 0
    reporter.setTransports(transport)
    const timer = reporter.activityTimer("long")
    timer.start()
    clock.advance(20_000)
    reporter.progressInterval = 5
    reporter.silent = true
    clock.advance(20_000)
    expect(heartbeats).toEqual([])
    reporter.silent = false
    timer.end()
    const out = memoryStream()
    consoleTransport({ stdout: out.stream, silent: true }).heartbeat!([
      { id: "1", text: "x", type: "spinner", elapsed: 9 },
    ])
    expect(out.text()).toBe("")
  })

  it("ends the activities of a failed step (they are not reported as running forever)", async () => {
    const clock = fakeClock()
    const { events, heartbeats, transport } = capture()
    reporter.silent = false
    reporter.progressInterval = 5
    reporter.setTransports(transport)
    const finished = reporter.activityTimer("finished")
    let progress: ReturnType<typeof reporter.createProgress> | undefined
    await expect(
      endActivitiesOnError(async () => {
        finished.start()
        finished.end()
        progress = reporter.createProgress("run page queries", 10)
        progress.start()
        progress.tick(3)
        throw new Error("worker died")
      }),
    ).rejects.toThrow("worker died")
    expect(events.filter((e) => e.kind === "end").map((e) => e.activity)).toMatchObject([
      { text: "finished", outcome: "success" },
      { text: "run page queries", outcome: "failed", current: 3 },
    ])
    expect(vi.getTimerCount()).toBe(0)
    clock.advance(10_000)
    expect(heartbeats).toEqual([])
    // (an end afterwards changes nothing)
    progress!.end()
    expect(events.filter((e) => e.kind === "end")).toHaveLength(2)
  })

  it("runs a timer only while activities run", () => {
    const clock = fakeClock()
    const { transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    expect(vi.getTimerCount()).toBe(0)
    const timer = reporter.activityTimer("spin")
    timer.start()
    expect(vi.getTimerCount()).toBe(1)
    clock.advance(1000)
    timer.end()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("goes to the current transports", () => {
    const clock = fakeClock()
    const a = capture()
    const b = capture()
    reporter.silent = false
    reporter.progressInterval = 5
    reporter.setTransports(a.transport)
    const timer = reporter.activityTimer("config swap")
    timer.start()
    reporter.setTransports(b.transport)
    clock.advance(6000)
    timer.end()
    expect(a.heartbeats).toEqual([])
    expect(b.heartbeats).toHaveLength(1)
    expect(b.events.map((e) => e.kind)).toEqual(["end"])
  })

  it("takes the interval from LITTLE_GATSBY_PROGRESS_INTERVAL", () => {
    expect(progressIntervalFromEnv("0")).toBe(0)
    expect(progressIntervalFromEnv("2.5")).toBe(2.5)
    expect(progressIntervalFromEnv(" 10 ")).toBe(10)
    for (const value of ["abc", "", "-1", undefined])
      expect(progressIntervalFromEnv(value)).toBe(undefined)
    const clock = fakeClock()
    const { heartbeats, transport } = capture()
    reporter.silent = false
    reporter.setTransports(transport)
    const previous = process.env.LITTLE_GATSBY_PROGRESS_INTERVAL
    process.env.LITTLE_GATSBY_PROGRESS_INTERVAL = "2"
    try {
      const timer = reporter.activityTimer("env")
      timer.start()
      clock.advance(1900)
      expect(heartbeats).toEqual([])
      clock.advance(200)
      expect(heartbeats).toHaveLength(1)
      timer.end()
    } finally {
      if (previous === undefined) delete process.env.LITTLE_GATSBY_PROGRESS_INTERVAL
      else process.env.LITTLE_GATSBY_PROGRESS_INTERVAL = previous
    }
  })

  it("formats running activities", () => {
    const spinner = { id: "1", text: "source and transform nodes", type: "spinner" as const }
    const progress = { id: "2", text: "x", type: "progress" as const }
    expect(activityRunningText({ ...spinner, elapsed: 12.9 })).toBe(
      "source and transform nodes - running for 12s",
    )
    expect(activityRunningText({ ...spinner, elapsed: 12.9, status: "41022 nodes" })).toBe(
      "source and transform nodes - running for 12s - 41022 nodes",
    )
    expect(
      activityRunningText({
        ...progress,
        text: "run page queries and build static HTML",
        current: 5800,
        total: 8422,
        elapsed: 10,
        status: "3 workers, 6100/8422 queries",
      }),
    ).toBe(
      "run page queries and build static HTML - running for 10s - 5800/8422 68% 580.00/s - 3 workers, 6100/8422 queries",
    )
    expect(activityRunningText({ ...progress, current: 12, total: 0, elapsed: 4 })).toBe(
      "x - running for 4s - 12 3.00/s",
    )
    expect(activityRunningText({ ...progress, current: 0, total: 8422, elapsed: 6 })).toBe(
      "x - running for 6s - 0/8422 0%",
    )
    expect(activityRunningText({ ...progress, current: 0, total: 0, elapsed: 6 })).toBe(
      "x - running for 6s",
    )
    expect(activityRunningText({ ...spinner, elapsed: 64.2 })).toMatch(/running for 1m 04s$/)
    expect(activityRunningText({ ...spinner, elapsed: 3725 })).toMatch(/running for 1h 02m$/)
    expect(activityRunningText({ ...progress, current: 9000, total: 8422, elapsed: 9 })).toBe(
      "x - running for 9s - 9000/8422 100% 1000.00/s",
    )
  })
})
