import { parseArgs, type ParseArgsConfig } from "node:util"
import pkg from "../../package.json" with { type: "json" }
import { bytes, num, percent } from "../client/format"
import type { NodeRow, RecordInfo } from "../protocol"
import { check, type CheckReport } from "./check"
import { OpenError } from "./errors"
import { isClosedPipe, writeExport, writeLines } from "./export"
import { closeAllOffline, openOffline, type OfflineStore } from "./open"
import {
  DEFAULT_MAX_BYTES,
  allNodes,
  getNode,
  nodes,
  parsePath,
  stats,
  UnreadableNode,
  type GetResult,
  type OfflineSummary,
} from "./queries"

// The `little-gatsby-devtools` command (see USAGE and COMMANDS): human output is aligned text,
// --json one JSON document on stdout; diagnostics go to stderr.

const NAME = "little-gatsby-devtools"

/** exit codes */
export const EXIT = {
  OK: 0,
  /** the query found a problem: check errors, no such node or path, a value that cannot be read */
  PROBLEM: 1,
  /** the input could not be opened */
  OPEN: 2,
  USAGE: 64,
} as const

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const

export interface CliIo {
  stdout: NodeJS.WritableStream & { isTTY?: boolean }
  stderr: NodeJS.WritableStream
  /** handle SIGINT, SIGTERM and SIGHUP (clean up, exit with 128 + n) (default true) */
  signals?: boolean
  /** where archives are extracted (default: the OS temp dir) */
  tmpDir?: string
}

class UsageError extends Error {}

type Flags = Record<string, string | boolean | undefined>

interface Context {
  io: CliIo
  args: string[]
  flags: Flags
  json: boolean
  out(text: string): void
  err(text: string): void
  /** prints a JSON document on stdout */
  print(value: unknown): void
  open(input: string): Promise<OfflineStore>
  /** set by a command that stops on a signal itself (serve): resolves its run with the code */
  stop?: (code: number) => void
}

interface Command {
  /** e.g. "stats <input>" */
  usage: string
  summary: string
  options: NonNullable<ParseArgsConfig["options"]>
  /** help lines of the command's own flags */
  help: [flag: string, text: string][]
  positionals: [min: number, max: number]
  /** takes --core and --json */
  store: boolean
  run(ctx: Context): Promise<number>
}

const STORE_OPTIONS = { core: { type: "string" }, json: { type: "boolean" } } as const

const STORE_HELP: [string, string][] = [
  ["--json", 'machine output on stdout (errors too: {"error": {"code", "message"}})'],
  ["--core <dir>", "load little-gatsby from this installation (the version that wrote the store)"],
]

function integer(flags: Flags, name: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  const text = flags[name]
  if (text === undefined) return undefined
  if (typeof text !== "string" || !/^\d+$/.test(text) || Number(text) < min || Number(text) > max)
    throw new UsageError(
      `--${name} must be an integer from ${min}${max === Number.MAX_SAFE_INTEGER ? "" : ` to ${max}`} (got ${String(text)})`,
    )
  return Number(text)
}

/** aligned columns (two spaces apart; the last column is not padded) */
function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)))
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd()
  return [line(header), ...rows.map(line)].join("\n") + "\n"
}

/** label/value lines (null values are left out) */
function fields(rows: [string, string | null | undefined][], indent = "  "): string {
  const shown = rows.filter((r): r is [string, string] => r[1] != null)
  const width = Math.max(...shown.map(([k]) => k.length))
  return shown.map(([k, v]) => `${indent}${k.padEnd(width)}  ${v}`).join("\n") + "\n"
}

const plural = (n: number, word: string) => `${num(n)} ${word}${n === 1 ? "" : "s"}`
const short = (digest: string | null | undefined) =>
  digest ? (digest.length > 12 ? digest.slice(0, 12) : digest) : "–"
const dash = (value: string | number | null | undefined) =>
  value === null || value === undefined ? "–" : typeof value === "number" ? num(value) : value

function nodeRows(rows: NodeRow[]): string[][] {
  return rows.map((r) => [
    r.id,
    dash(r.type),
    dash(r.parent),
    short(r.digest),
    dash(r.offset),
    dash(r.size),
  ])
}
const NODE_HEADER = ["ID", "TYPE", "PARENT", "DIGEST", "OFFSET", "SIZE"]

/** notes from opening, on stderr (human output) */
function printNotes(ctx: Context, opened: OfflineStore, unpersisted = true) {
  if (ctx.json) return
  for (const note of opened.source.notes) ctx.err(`note: ${note}\n`)
  if (unpersisted && opened.source.unpersistedBytes)
    ctx.err(
      `note: ${num(opened.source.unpersistedBytes)} bytes past the persisted length are not shown (a run wrote without persisting)\n`,
    )
}

/** opens the input, runs fn, closes it; notes: print the notes of opening (unpersisted: theirs too) */
async function withStore(
  ctx: Context,
  fn: (opened: OfflineStore) => Promise<number> | number,
  notes: "all" | "opening" | "none" = "all",
): Promise<number> {
  const opened = await ctx.open(ctx.args[0]!)
  try {
    if (notes !== "none") printNotes(ctx, opened, notes === "all")
    return await fn(opened)
  } finally {
    opened.close()
  }
}

function formatStats(summary: OfflineSummary): string {
  let out = ""
  const { source } = summary
  if (source.mode === "offline") {
    out += "Source\n"
    out += fields([
      ["input", source.input],
      ["archive", source.archive],
      ["location", source.location],
      ["writer", source.writerVersion && `little-gatsby ${source.writerVersion}`],
      [
        "build persisted",
        source.buildPersisted === null ? "unknown" : source.buildPersisted ? "yes" : "no",
      ],
      [
        "unpersisted",
        source.unpersistedBytes === null
          ? "unknown"
          : source.unpersistedBytes === 0
            ? "none"
            : `${num(source.unpersistedBytes)} bytes past the persisted length (not shown)`,
      ],
      ...source.notes.map((note): [string, string] => ["note", note]),
    ])
  }
  out += "\nStore\n"
  out += fields([
    ["store", summary.store],
    ["nodes", num(summary.nodes)],
    ["types", num(summary.types.length)],
    ["max counter", dash(summary.maxCounter)],
  ])
  const lf = summary.logfile
  if (lf) {
    out += fields([
      ["persisted", `${bytes(lf.fileEnd)} (${num(lf.fileEnd)} bytes)`],
      ["live", bytes(lf.liveBytes)],
      ["garbage", `${bytes(lf.garbage)} (${percent(lf.garbageShare)})`],
      ["log entries", num(lf.logEntries)],
      ["structures", `${num(lf.structures)} of ${num(lf.maxStructures)}`],
      ["data id", dash(lf.dataId)],
      ["snapshot id", dash(lf.snapshotId)],
    ])
    if (lf.files.length) {
      out += "\nFiles\n"
      out += table(
        ["NAME", "SIZE", "ROLE"],
        lf.files.map((f) => [f.name, bytes(f.size), f.role]),
      ).replace(/^/gm, "  ")
    }
  }
  return out
}

const recordText = (record: RecordInfo | null) =>
  record?.offset != null ? `offset ${num(record.offset)}, ${num(record.size ?? 0)} bytes` : "–"

function formatGet(result: GetResult): string {
  const digest =
    result.digest === result.contentDigest
      ? `${dash(result.digest)} (index and contentDigest agree)`
      : `${dash(result.digest)} (index) ≠ ${dash(result.contentDigest)} (contentDigest)`
  const parent = result.parent
    ? `${result.parent.id} ${result.parent.exists ? `(${result.parent.type})` : "(missing!)"}`
    : "none"
  const missing = result.children.filter((c) => !c.exists).length
  const other = result.children.filter((c) => c.exists && !c.parentMatches).length
  const marks = [missing && `${missing} missing!`, other && `${other} naming another parent!`]
    .filter(Boolean)
    .join(", ")
  return fields(
    [
      ["id", result.id],
      ["type", dash(result.type)],
      ["owner", dash(result.owner)],
      ["digest", digest],
      ["parent", parent],
      ["children", `${num(result.childrenTotal)}${marks ? ` (${marks})` : ""}`],
      ["record", recordText(result.record)],
      ["path", result.path.length ? JSON.stringify(result.path) : null],
    ],
    "",
  )
}

function formatCheck(report: CheckReport): string {
  let out =
    report.errors || report.warnings
      ? `${plural(report.errors, "error")}, ${plural(report.warnings, "warning")}\n`
      : "ok\n"
  for (const issue of report.issues) {
    out += `\n${issue.severity}  ${issue.code}  ${num(issue.count)}\n  ${issue.message}\n`
    if (issue.ids.length) {
      const shown = issue.ids.slice(0, 5)
      const more = issue.count - shown.length
      out += `  ${shown.join(", ")}${more > 0 ? ` (+${num(more)} more)` : ""}\n`
    }
  }
  out += `\nchecked ${num(report.nodes)} nodes (level ${report.level}${report.level === 1 ? "; --decode reads every value" : ""})\n`
  return out
}

const COMMANDS: Record<string, Command> = {
  serve: {
    usage: "serve <input>",
    summary: "the Datastore panel in a browser (until Ctrl+C)",
    options: {
      port: { type: "string" },
      open: { type: "boolean" },
      "no-open": { type: "boolean" },
    },
    help: [
      ["--port <n>", "pinned (default: 9871, or a free port when it is taken)"],
      ["--open, --no-open", "open a browser (default: when stdout is a terminal)"],
    ],
    positionals: [1, 1],
    store: true,
    async run(ctx) {
      const { flags, io } = ctx
      const { servePanel } = await import("./serve")
      if (flags.open && flags["no-open"]) throw new UsageError("--open and --no-open conflict")
      const port = integer(flags, "port", 0, 65535)
      const open = flags.open ? true : flags["no-open"] ? false : io.stdout.isTTY === true
      const opened = await ctx.open(ctx.args[0]!)
      // (devframe prints the one-time-code banner with console.log: keep stdout JSON)
      if (ctx.json) console.log = console.info = console.error
      let server: Awaited<ReturnType<typeof servePanel>>
      try {
        printNotes(ctx, opened)
        server = await servePanel(opened, { port, open })
      } catch (error) {
        opened.close()
        const reason = listenFailure(error, port)
        if (reason === null) throw error
        fail(ctx, "SERVE", reason)
        return EXIT.PROBLEM
      }
      if (ctx.json)
        ctx.out(
          `${JSON.stringify({ url: server.url, port: server.port, source: opened.source })}\n`,
        )
      else {
        const s = stats(opened)
        ctx.out(
          `Datastore panel for ${opened.source.input} (${s.store}, ${num(s.nodes)} nodes): ${server.url}\n`,
        )
        ctx.err(
          "read-only. A browser this command opens is let in; others ask for a one-time code, printed here. Ctrl+C stops it.\n",
        )
      }
      return new Promise<number>((resolve) => {
        ctx.stop = (code) =>
          void server
            .close()
            .catch(() => {})
            .finally(() => {
              opened.close()
              resolve(code)
            })
      })
    },
  },

  stats: {
    usage: "stats <input>",
    summary: "where the store comes from, its counts, bytes and files",
    options: {},
    help: [],
    positionals: [1, 1],
    store: true,
    run: (ctx) =>
      withStore(
        ctx,
        (opened) => {
          const summary = stats(opened)
          if (ctx.json) ctx.print(summary)
          else ctx.out(formatStats(summary))
          return EXIT.OK
        },
        "none",
      ),
  },

  types: {
    usage: "types <input>",
    summary: "the node types with their counts",
    options: {},
    help: [],
    positionals: [1, 1],
    store: true,
    run: (ctx) =>
      withStore(ctx, (opened) => {
        const rows = stats(opened).types
        if (ctx.json) ctx.print(rows)
        else
          ctx.out(
            table(
              ["TYPE", "COUNT", "INDEX"],
              rows.map((r) => [r.type, num(r.count), dash(r.typeIndex)]),
            ),
          )
        return EXIT.OK
      }),
  },

  nodes: {
    usage: "nodes <input>",
    summary: "node rows: id, type, parent, digest, record offset and size",
    options: {
      type: { type: "string" },
      search: { type: "string" },
      offset: { type: "string" },
      limit: { type: "string" },
      all: { type: "boolean" },
    },
    help: [
      ["--type <type>", "only nodes of this type"],
      ["--search <text>", "case-insensitive substring of the id (an exact id first)"],
      ["--offset <n>", "the first row (default 0)"],
      ["--limit <n>", "rows (default 50, at most 500)"],
      ["--all", "every row as NDJSON (one row per line)"],
    ],
    positionals: [1, 1],
    store: true,
    run(ctx) {
      const { flags } = ctx
      const query = {
        type: flags.type as string | undefined,
        search: flags.search as string | undefined,
      }
      const offset = integer(flags, "offset", 0) ?? 0
      const limit = Math.min(500, integer(flags, "limit", 1) ?? 50)
      return withStore(ctx, async (opened) => {
        if (flags.all) {
          const lines = function* () {
            for (const row of allNodes(opened, query)) yield JSON.stringify(row)
          }
          await writeLines(ctx.io.stdout, lines())
          return EXIT.OK
        }
        const result = nodes(opened, { ...query, offset, limit })
        if (ctx.json) ctx.print(result)
        else {
          ctx.out(table(NODE_HEADER, nodeRows(result.rows)))
          ctx.out(
            result.rows.length
              ? `rows ${num(result.offset + 1)}–${num(result.offset + result.rows.length)} of ${num(result.total)}\n`
              : `no rows (${num(result.total)} in all)\n`,
          )
        }
        return EXIT.OK
      })
    },
  },

  get: {
    usage: "get <input> <id>",
    summary: "a node: its index entry and record, and its value as JSON",
    options: {
      path: { type: "string" },
      "max-bytes": { type: "string" },
      meta: { type: "boolean" },
    },
    help: [
      [
        "--path <path>",
        'a part of the value: a.b[0], a["key"], or a JSON array ["a", 0]; a Map entry: m[n][0] (key), m[n][1] (value)',
      ],
      ["--max-bytes <n>", "cut the JSON at n bytes (default 5 MB)"],
      ["--meta", "the index entry and record only, no value"],
    ],
    positionals: [2, 2],
    store: true,
    run(ctx) {
      const { flags } = ctx
      const id = ctx.args[1]!
      const path = typeof flags.path === "string" ? parsePath(flags.path) : []
      const maxBytes = integer(flags, "max-bytes", 1) ?? DEFAULT_MAX_BYTES
      return withStore(ctx, (opened) => {
        let result: GetResult | null
        try {
          result = getNode(opened, id, { path, maxBytes, value: !flags.meta })
        } catch (error) {
          if (!(error instanceof UnreadableNode)) throw error
          return failUnreadable(ctx, error)
        }
        if (!result) {
          fail(ctx, "NOT_FOUND", `no node with the id ${JSON.stringify(id)}`)
          return EXIT.PROBLEM
        }
        const { json, ...meta } = result
        if (ctx.json) {
          const value =
            json === null
              ? {}
              : result.truncated
                ? { json }
                : { value: JSON.parse(json) as unknown }
          ctx.print({ ...meta, ...value })
        } else {
          ctx.out(formatGet(result))
          if (json !== null)
            ctx.out(`\n${result.truncated ? json : JSON.stringify(JSON.parse(json), null, 2)}\n`)
        }
        if (result.truncated)
          ctx.err(
            `[truncated at ${num(maxBytes)} bytes: --path narrows it, --max-bytes raises it]\n`,
          )
        return EXIT.OK
      })
    },
  },

  export: {
    usage: "export <input>",
    summary: "the nodes as NDJSON (one node per line, in the store's order)",
    options: {
      type: { type: "string" },
      "max-node-bytes": { type: "string" },
    },
    help: [
      ["--type <type>", "only nodes of this type"],
      [
        "--max-node-bytes <n>",
        'a node with more JSON is written as a stub with "$truncated" (default 5 MB)',
      ],
    ],
    positionals: [1, 1],
    store: true,
    run(ctx) {
      const { flags } = ctx
      const maxBytes = integer(flags, "max-node-bytes", 1) ?? DEFAULT_MAX_BYTES
      return withStore(ctx, async (opened) => {
        const unreadable = await writeExport(opened, {
          type: flags.type as string | undefined,
          maxBytes,
          stdout: ctx.io.stdout,
          warn: (message) => ctx.err(`warning: ${message}\n`),
          error: (message) => ctx.err(`error: ${message}\n`),
        })
        if (!unreadable) return EXIT.OK
        ctx.err(`error: ${plural(unreadable, "node")} could not be read\n`)
        return EXIT.PROBLEM
      })
    },
  },

  check: {
    usage: "check <input>",
    summary: "the store's consistency: files, index and record headers (--decode: values too)",
    options: {
      decode: { type: "boolean" },
      strict: { type: "boolean" },
    },
    help: [
      ["--decode", "also read every value and compare it with the index"],
      ["--strict", "warnings fail too (exit 1)"],
    ],
    positionals: [1, 1],
    store: true,
    run(ctx) {
      const { flags } = ctx
      return withStore(
        ctx,
        (opened) => {
          const report = check(opened, { decode: flags.decode === true })
          if (ctx.json) ctx.print(report)
          else ctx.out(formatCheck(report))
          return !report.ok || (flags.strict && report.warnings) ? EXIT.PROBLEM : EXIT.OK
        },
        "opening",
      )
    },
  },

  mcp: {
    usage: "mcp <input>",
    summary: "an MCP server on stdio for coding agents (read-only tools)",
    options: { core: { type: "string" } },
    help: [["--core <dir>", "load little-gatsby from this installation"]],
    positionals: [1, 1],
    store: false,
    async run(ctx) {
      // stdout belongs to JSON-RPC: everything else goes to stderr (before anything is loaded)
      console.log = console.info = console.debug = console.error
      const { runMcp } = await import("./mcp")
      return runMcp(ctx.args[0]!, { core: ctx.flags.core as string | undefined })
    },
  },
}

/** an error: {"error"} on stdout with --json, a message on stderr */
function fail(ctx: Context, code: string, message: string) {
  if (ctx.json) ctx.print({ error: { code, message } })
  ctx.err(`error: ${message}\n`)
}

/** a node whose value cannot be read: what the index says of it, and DECODE_FAILED (exit 1) */
function failUnreadable(ctx: Context, error: UnreadableNode): number {
  const { id, meta } = error
  const message = `${error.message.replace(/^DECODE_FAILED: /, "")} (check --decode lists every such node)`
  if (ctx.json) ctx.print({ error: { code: error.code, message }, id, ...meta })
  else
    ctx.out(
      fields(
        [
          ["id", id],
          ["type", dash(meta.type)],
          ["digest", dash(meta.digest)],
          ["parent", meta.parent ?? "none"],
          ["record", recordText(meta.record)],
        ],
        "",
      ),
    )
  ctx.err(`error: ${message}\n`)
  return EXIT.PROBLEM
}

/** why serve could not listen (null: another error) */
export function listenFailure(error: unknown, port: number | undefined): string | null {
  const e = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }
  // (no free port found)
  if (e?.name === "GetPortError") return `cannot listen on localhost: ${String(e.message)}`
  // (devframe's DF0052 has the listen error as its cause)
  if (e?.code !== "DF0052") return null
  const cause = e.cause as NodeJS.ErrnoException | undefined
  if (cause?.code === "EADDRINUSE" && port !== undefined)
    return `port ${port} is in use (leave out --port for a free one)`
  return `cannot listen on localhost${port === undefined ? "" : `:${port}`}: ${cause?.message ?? String(e.message)}`
}

export const USAGE = `${NAME} ${pkg.version}: inspect a little-gatsby logfile node datastore saved on disk, read-only

Usage: ${NAME} <command> <input> [flags]

<input> is a site, its .cache directory, a logfile store directory or file, or a .tar,
.tar.gz/.tgz or .zip archive of one (read from a temporary copy). Nothing is written to it: the
store is read as the last persist left it.

Commands:
${fields(Object.values(COMMANDS).map((c) => [c.usage, c.summary]))}
Flags of the commands that read a store:
${fields([...STORE_HELP, ["-h, --help", "a command's flags"]])}
Exit codes: 0 ok; 1 a problem found (check errors, no such node or path, a value that cannot be
read); 2 the input could not be opened; 64 a usage error; 130 / 143 interrupted (SIGINT / SIGTERM).

Examples:
  ${NAME} stats ./staging-cache.tgz
  ${NAME} get .cache 'SitePage /about/' --path pageContext
  ${NAME} export .cache --type MarkdownRemark > nodes.ndjson
  ${NAME} serve .
`

function commandUsage(name: string, command: Command): string {
  const flags = command.store ? [...command.help, ...STORE_HELP] : command.help
  return (
    `Usage: ${NAME} ${command.usage}${flags.length ? " [flags]" : ""}\n\n${command.summary}\n` +
    (flags.length ? `\nFlags:\n${fields(flags)}` : "") +
    (name === "mcp"
      ? `\nE.g. claude mcp add lg-datastore -- npx ${NAME} mcp ./staging-cache\n`
      : "")
  )
}

/** runs the command line (without node and the script); resolves with the exit code */
export async function main(argv: string[], io: Partial<CliIo> = {}): Promise<number> {
  const cli: CliIo = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    signals: io.signals ?? true,
    tmpDir: io.tmpDir,
  }
  // the reader of stdout went away (EPIPE, e.g. `| head`): the rest of the output is dropped and
  // the command ends as it would (the listener stays: the error can come after main returns)
  let closed = false
  const onClosed = (error: unknown) => {
    if (!isClosedPipe(error)) throw error
    closed = true
  }
  cli.stdout.on("error", onClosed)
  const out = (text: string) => {
    if (closed) return
    try {
      cli.stdout.write(text)
    } catch (error) {
      // (Bun throws EPIPE here)
      onClosed(error)
    }
  }
  const err = (text: string) => void cli.stderr.write(text)
  const [name, ...rest] = argv
  if (name === undefined) {
    err(USAGE)
    return EXIT.USAGE
  }
  if (name === "--help" || name === "-h" || name === "help") {
    const topic = rest[0]
    if (topic && Object.hasOwn(COMMANDS, topic)) out(commandUsage(topic, COMMANDS[topic]!))
    else if (topic) {
      err(`error: unknown command ${JSON.stringify(topic)}\n\n${USAGE}`)
      return EXIT.USAGE
    } else out(USAGE)
    return EXIT.OK
  }
  if (name === "--version" || name === "-v") {
    out(`${pkg.version}\n`)
    return EXIT.OK
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : undefined
  const jsonAsked = rest.includes("--json")
  if (!command) {
    const message = `unknown command ${JSON.stringify(name)} (${Object.keys(COMMANDS).join(", ")})`
    if (jsonAsked) out(`${JSON.stringify({ error: { code: "USAGE", message } }, null, 2)}\n`)
    err(`error: ${message}\n${NAME} --help lists the commands and their flags\n`)
    return EXIT.USAGE
  }
  const usageError = (message: string) => {
    if (jsonAsked && command.store)
      out(`${JSON.stringify({ error: { code: "USAGE", message } }, null, 2)}\n`)
    err(`error: ${message}\n\n${commandUsage(name, command)}`)
    return EXIT.USAGE
  }

  let parsed: { values: Flags; positionals: string[] }
  try {
    parsed = parseArgs({
      args: rest,
      options: {
        ...(command.store ? STORE_OPTIONS : {}),
        ...command.options,
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    }) as { values: Flags; positionals: string[] }
  } catch (error) {
    return usageError((error as Error).message)
  }
  if (parsed.values.help) {
    out(commandUsage(name, command))
    return EXIT.OK
  }
  const [min, max] = command.positionals
  if (parsed.positionals.length < min || parsed.positionals.length > max)
    return usageError(
      parsed.positionals.length < min
        ? `missing arguments: ${command.usage}`
        : `unexpected arguments: ${parsed.positionals.slice(max).join(" ")}`,
    )

  const flags = parsed.values
  const json = flags.json === true
  const ctx: Context = {
    io: cli,
    args: parsed.positionals,
    flags,
    json,
    out,
    err,
    print: (value) => out(`${JSON.stringify(value, null, 2)}\n`),
    open: (input) =>
      openOffline(input, {
        core: flags.core as string | undefined,
        tmpDir: cli.tmpDir,
      }),
  }

  // (a command with `stop` stops itself; else, on a second signal or after 3 s: clean up and exit)
  const handlers = new Map<string, () => void>()
  if (cli.signals)
    for (const [signal, n] of Object.entries(SIGNALS)) {
      const handler = () => {
        const stop = ctx.stop
        ctx.stop = undefined
        if (!stop) {
          closeAllOffline()
          process.exit(128 + n)
        }
        // (a connection that keeps the process alive after closing: exit anyway)
        setTimeout(handler, 3000).unref()
        stop(128 + n)
      }
      handlers.set(signal, handler)
      process.on(signal, handler)
    }
  try {
    return await command.run(ctx)
  } catch (error) {
    if (error instanceof UsageError) return usageError(error.message)
    if (error instanceof OpenError) {
      fail(ctx, error.code, error.message)
      return EXIT.OPEN
    }
    const coded = /^(BAD_INPUT|NOT_FOUND|DECODE_FAILED): (.*)$/s.exec(
      String((error as Error)?.message),
    )
    if (coded) {
      fail(ctx, coded[1]!, coded[2]!)
      return coded[1] === "BAD_INPUT" ? EXIT.USAGE : EXIT.PROBLEM
    }
    if (json)
      ctx.print({ error: { code: "ERROR", message: String((error as Error)?.message ?? error) } })
    err(`${(error as Error)?.stack ?? String(error)}\n`)
    return EXIT.PROBLEM
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}
