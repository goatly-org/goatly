import fs from "node:fs"
import path from "node:path"
import { parseArgs, type ParseArgsConfig } from "node:util"
import pkg from "../../package.json" with { type: "json" }
import { bytes, num, percent } from "../client/format"
import type { NodeRow, Summary } from "../protocol"
import { check, type CheckReport } from "./check"
import { OpenError, SQLITE_MESSAGE } from "./errors"
import { ExportError, writeExport, writeLines } from "./export"
import { extractArchive } from "./extract"
import { DEFAULT_MAX_EXTRACT_BYTES, closeAllOffline, openOffline, type OfflineStore } from "./open"
import {
  DEFAULT_MAX_BYTES,
  QueryError,
  allNodes,
  find,
  getNode,
  nodes,
  parsePath,
  stats,
  types,
  type FindCondition,
  type GetResult,
} from "./queries"
import { resolveStoreInput } from "./resolve"

// The `little-gatsby-devtools` command: inspect a logfile store saved on disk, read-only (the
// commands, their flags and exit codes are in USAGE and COMMANDS). Arguments are parsed with
// node:util parseArgs (strict); human output is plain aligned text, --json prints one JSON document
// (NDJSON where noted) on stdout; diagnostics go to stderr.

const NAME = "little-gatsby-devtools"

/** exit codes */
export const EXIT = {
  OK: 0,
  /** the query found a problem: check errors, no such node or path */
  PROBLEM: 1,
  /** the input could not be opened (or an export target is refused) */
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

type Flags = Record<string, string | boolean | string[] | undefined>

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
}

interface Command {
  /** e.g. "stats <input>" */
  usage: string
  summary: string
  options: NonNullable<ParseArgsConfig["options"]>
  /** help lines of the command's own flags */
  help: [flag: string, text: string][]
  positionals: [min: number, max: number]
  /** takes --core, --json and --max-extract-size */
  store: boolean
  run(ctx: Context): Promise<number>
}

const STORE_OPTIONS = {
  core: { type: "string" },
  json: { type: "boolean" },
  "max-extract-size": { type: "string" },
} as const

const STORE_HELP: [string, string][] = [
  ["--json", 'machine output on stdout (errors too: {"error": {"code", "message"}})'],
  ["--core <dir>", "load little-gatsby from this installation (the version that wrote the store)"],
  [
    "--max-extract-size <n>",
    "the most bytes extracted from an archive (default 8g; k, m and g suffixes)",
  ],
]

const NODES_OPTIONS = {
  type: { type: "string" },
  search: { type: "string" },
  offset: { type: "string" },
  limit: { type: "string" },
  all: { type: "boolean" },
} as const

const NODES_HELP: [string, string][] = [
  ["--type <type>", "only nodes of this type"],
  ["--search <text>", "case-insensitive substring of the id (an exact id first)"],
  ["--offset <n>", "the first row (default 0)"],
  ["--limit <n>", "rows (default 50, at most 500)"],
  ["--all", "every row (with --json: NDJSON, one row per line)"],
]

// ---- helpers ------------------------------------------------------------------------------------

function integer(flags: Flags, name: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  const text = flags[name]
  if (text === undefined) return undefined
  if (typeof text !== "string" || !/^\d+$/.test(text) || Number(text) < min || Number(text) > max)
    throw new UsageError(
      `--${name} must be an integer from ${min}${max === Number.MAX_SAFE_INTEGER ? "" : ` to ${max}`} (got ${String(text)})`,
    )
  return Number(text)
}

/** "8g", "512m", "100k", "4096": bytes (k = 1024) */
export function parseSize(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)(?:i?b)?$/i.exec(text.trim())
  if (!m) return null
  const power = ["", "k", "m", "g", "t"].indexOf(m[2]!.toLowerCase())
  const value = Math.floor(Number(m[1]) * 1024 ** power)
  return Number.isSafeInteger(value) ? value : null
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

/** label/value lines */
function fields(rows: [string, string | null | undefined][], indent = ""): string {
  const shown = rows.filter((r): r is [string, string] => r[1] != null)
  const width = Math.max(...shown.map(([k]) => k.length))
  return shown.map(([k, v]) => `${indent}${k.padEnd(width)}  ${v}`).join("\n") + "\n"
}

const plural = (n: number, word: string) => `${num(n)} ${word}${n === 1 ? "" : "s"}`
const short = (digest: string | null | undefined) =>
  digest ? (digest.length > 12 ? digest.slice(0, 12) : digest) : "–"
const dash = (value: string | number | null | undefined) =>
  value === null || value === undefined ? "–" : typeof value === "number" ? num(value) : value

/** splits `<path><sep><value>` at the first separator outside brackets and quotes */
function splitCondition(text: string, sep: "=" | "~", flag: string): [string, string] {
  let depth = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === "\\") i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === "[") depth++
    else if (c === "]") depth--
    else if (c === sep && depth === 0 && i > 0) return [text.slice(0, i), text.slice(i + 1)]
  }
  throw new UsageError(`${flag} takes <path>${sep}<value> (got ${JSON.stringify(text)})`)
}

function asList(value: Flags[string]): string[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [String(value)]
}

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

// ---- human output -------------------------------------------------------------------------------

function formatStats(summary: Summary): string {
  let out = ""
  const { source } = summary
  if (source.mode === "offline") {
    out += "Source\n"
    out += fields(
      [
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
      ],
      "  ",
    )
  }
  out += "\nStore\n"
  out += fields(
    [
      ["store", summary.store],
      ["nodes", num(summary.nodes)],
      ["types", num(summary.types.length)],
      ["max counter", dash(summary.maxCounter)],
    ],
    "  ",
  )
  const lf = summary.logfile
  if (lf) {
    out += fields(
      [
        ["persisted", `${bytes(lf.fileEnd)} (${num(lf.fileEnd)} bytes)`],
        ["live", bytes(lf.liveBytes)],
        ["garbage", `${bytes(lf.garbage)} (${percent(lf.garbageShare)})`],
        ["log entries", num(lf.logEntries)],
        ["structures", `${num(lf.structures)} of ${num(lf.maxStructures)}`],
        ["data id", dash(lf.dataId)],
        ["snapshot id", dash(lf.snapshotId)],
      ],
      "  ",
    )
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
  const record = result.record
  return fields([
    ["id", result.id],
    ["type", dash(result.type)],
    ["owner", dash(result.owner)],
    ["digest", digest],
    ["parent", parent],
    ["children", `${num(result.childrenTotal)}${marks ? ` (${marks})` : ""}`],
    [
      "record",
      record?.offset != null ? `offset ${num(record.offset)}, ${num(record.size ?? 0)} bytes` : "–",
    ],
    ["path", result.path.length ? JSON.stringify(result.path) : null],
  ])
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
  const { files, index, decode } = report.timings
  out += `\nchecked ${num(report.nodes)} nodes (level ${report.level}${report.level === 1 ? "; --decode reads every value" : ""}) in ${Math.round(files + index + (decode ?? 0))} ms\n`
  return out
}

// ---- commands -----------------------------------------------------------------------------------

async function nodesCommand(ctx: Context, search: string | undefined) {
  const { flags } = ctx
  const query = {
    type: (flags.type as string | undefined) ?? undefined,
    search: search ?? (flags.search as string | undefined),
  }
  const offset = integer(flags, "offset", 0) ?? 0
  const limit = Math.min(500, integer(flags, "limit", 1) ?? 50)
  return withStore(ctx, async (opened) => {
    if (flags.all) {
      if (ctx.json) {
        const lines = (function* () {
          for (const row of allNodes(opened, query)) yield JSON.stringify(row)
        })()
        await writeLines(ctx.io.stdout, lines)
        return EXIT.OK
      }
      let total = 0
      let page: NodeRow[] = []
      let first = true
      const flush = () => {
        const text = table(NODE_HEADER, nodeRows(page))
        ctx.out(first ? text : text.slice(text.indexOf("\n") + 1))
        first = false
        page = []
      }
      for (const row of allNodes(opened, query)) {
        page.push(row)
        total++
        if (page.length === 500) flush()
      }
      if (page.length || first) flush()
      ctx.out(`${num(total)} rows\n`)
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
}

const COMMANDS: Record<string, Command> = {
  serve: {
    usage: "serve <input>",
    summary: "the Datastore panel in a browser (until Ctrl+C)",
    options: {
      port: { type: "string" },
      host: { type: "string" },
      open: { type: "boolean" },
      "no-open": { type: "boolean" },
      "no-auth": { type: "boolean" },
    },
    help: [
      ["--port <n>", "pinned (default: 9871, or a free port when it is taken)"],
      ["--host <host>", "localhost (default), 127.0.0.1 or ::1 (loopback only)"],
      ["--open, --no-open", "open a browser (default: when stdout is a terminal)"],
      ["--no-auth", "no one-time code (any local process can read the store then)"],
    ],
    positionals: [1, 1],
    store: true,
    async run(ctx) {
      const { flags, io } = ctx
      const { LOOPBACK_HOSTS, servePanel } = await import("./serve")
      const host = (flags.host as string | undefined) ?? "localhost"
      if (!(LOOPBACK_HOSTS as readonly string[]).includes(host))
        throw new UsageError(
          `--host must be a loopback host: ${LOOPBACK_HOSTS.join(", ")} (got ${host})`,
        )
      if (flags.open && flags["no-open"]) throw new UsageError("--open and --no-open conflict")
      const port = integer(flags, "port", 0, 65535)
      const open = flags.open ? true : flags["no-open"] ? false : io.stdout.isTTY === true
      const auth = !flags["no-auth"]
      const opened = await ctx.open(ctx.args[0]!)
      // (devframe prints the one-time-code banner with console.log: keep stdout JSON)
      if (ctx.json) console.log = console.info = console.error
      let server: Awaited<ReturnType<typeof servePanel>>
      try {
        printNotes(ctx, opened)
        server = await servePanel(opened, { host, port, open, auth })
      } catch (error) {
        opened.close()
        if (
          error instanceof Error &&
          /EADDRINUSE|DF0052/.test(
            `${error.message} ${String((error as NodeJS.ErrnoException).code)}`,
          )
        )
          throw new ServeError(`port ${port} is in use (leave out --port for a free one)`)
        throw error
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
          auth
            ? `read-only. A browser this command opens is let in; others ask for a one-time code, printed here. Ctrl+C stops it.\n`
            : `read-only, no one-time code (--no-auth). Ctrl+C stops it.\n`,
        )
      }
      return new Promise<number>((resolve) => {
        let stopping = false
        const stop = (signal: keyof typeof SIGNALS) => {
          const code = 128 + SIGNALS[signal]
          if (stopping) process.exit(code)
          stopping = true
          // (a connection that keeps the process alive after closing)
          setTimeout(() => {
            closeAllOffline()
            process.exit(code)
          }, 3000).unref()
          void server
            .close()
            .catch(() => {})
            .finally(() => {
              opened.close()
              for (const name of Object.keys(SIGNALS)) process.off(name, handlers[name]!)
              resolve(code)
            })
        }
        const handlers: Record<string, () => void> = {}
        for (const name of Object.keys(SIGNALS) as (keyof typeof SIGNALS)[]) {
          handlers[name] = () => stop(name)
          process.on(name, handlers[name])
        }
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
    options: { sort: { type: "string" } },
    help: [["--sort name|count", "by name (default) or by count, largest first"]],
    positionals: [1, 1],
    store: true,
    run(ctx) {
      const sort = (ctx.flags.sort as string | undefined) ?? "name"
      if (sort !== "name" && sort !== "count")
        throw new UsageError(`--sort must be name or count (got ${sort})`)
      return withStore(ctx, (opened) => {
        const rows = types(opened, sort)
        if (ctx.json) ctx.print(rows)
        else
          ctx.out(
            table(
              ["TYPE", "COUNT", "INDEX"],
              rows.map((r) => [r.type, num(r.count), dash(r.typeIndex)]),
            ),
          )
        return EXIT.OK
      })
    },
  },

  nodes: {
    usage: "nodes <input>",
    summary: "node rows: id, type, parent, digest, record offset and size",
    options: NODES_OPTIONS,
    help: NODES_HELP,
    positionals: [1, 1],
    store: true,
    run: (ctx) => nodesCommand(ctx, undefined),
  },

  search: {
    usage: "search <input> <text>",
    summary: "nodes whose id contains the text (an exact id first): nodes --search <text>",
    options: NODES_OPTIONS,
    help: NODES_HELP.filter(([flag]) => !flag.startsWith("--search")),
    positionals: [2, 2],
    store: true,
    run(ctx) {
      if (ctx.flags.search !== undefined)
        throw new UsageError("search takes the text, not --search")
      return nodesCommand(ctx, ctx.args[1]!)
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
      ["--path <path>", 'a part of the value: a.b[0], a["key"], or a JSON array ["a", 0]'],
      ["--max-bytes <n>", "cut the JSON at n bytes (default 5 MB)"],
      ["--meta", "the index entry and record only, no value"],
    ],
    positionals: [2, 2],
    store: true,
    run(ctx) {
      const { flags } = ctx
      const id = ctx.args[1]!
      let path: ReturnType<typeof parsePath> = []
      if (typeof flags.path === "string") {
        try {
          path = parsePath(flags.path)
        } catch (error) {
          throw new UsageError(`--path: ${(error as Error).message}`)
        }
      }
      const maxBytes = integer(flags, "max-bytes", 1) ?? DEFAULT_MAX_BYTES
      return withStore(ctx, (opened) => {
        const result = getNode(opened, id, { path, maxBytes, value: !flags.meta })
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

  find: {
    usage: "find <input>",
    summary: "nodes whose values match (reads the values one by one)",
    options: {
      type: { type: "string" },
      where: { type: "string", multiple: true },
      contains: { type: "string", multiple: true },
      limit: { type: "string" },
      "max-scan": { type: "string" },
    },
    help: [
      ["--type <type>", "only nodes of this type"],
      [
        "--where <path>=<value>",
        'the value at the path equals: JSON (5, true, null, "5") or else a string (repeatable)',
      ],
      [
        "--contains <path>~<text>",
        "the string at the path contains the text, case-insensitive (repeatable)",
      ],
      ["--limit <n>", "matches (default 20, at most 500)"],
      ["--max-scan <n>", "the most nodes read (default: all)"],
    ],
    positionals: [1, 1],
    store: true,
    run(ctx) {
      const { flags } = ctx
      const where: FindCondition[] = []
      const pathOf = (text: string, flag: string) => {
        try {
          return parsePath(text)
        } catch (error) {
          throw new UsageError(`${flag}: ${(error as Error).message}`)
        }
      }
      for (const text of asList(flags.where)) {
        const [p, value] = splitCondition(text, "=", "--where")
        let equals: unknown
        try {
          equals = JSON.parse(value)
        } catch {
          equals = value
        }
        where.push({ path: pathOf(p, "--where"), equals })
      }
      for (const text of asList(flags.contains)) {
        const [p, value] = splitCondition(text, "~", "--contains")
        where.push({ path: pathOf(p, "--contains"), contains: value })
      }
      const limit = integer(flags, "limit", 1, 500) ?? 20
      const maxScan = integer(flags, "max-scan", 1)
      return withStore(ctx, (opened) => {
        const result = find(
          opened,
          { type: flags.type as string | undefined, where },
          { limit, maxScan },
        )
        if (ctx.json) ctx.print(result)
        else {
          if (result.matches.length)
            ctx.out(
              table(
                ["ID", "TYPE"],
                result.matches.map((m) => [m.id, dash(m.type)]),
              ),
            )
          ctx.out(
            `scanned ${num(result.scanned)} of ${num(result.total)}, matched ${num(result.matches.length)}${result.complete ? "" : " (stopped early: --limit, --max-scan)"}\n`,
          )
        }
        return EXIT.OK
      })
    },
  },

  export: {
    usage: "export <input>",
    summary: "the nodes as NDJSON (one node per line, in the store's order)",
    options: {
      type: { type: "string" },
      out: { type: "string" },
      force: { type: "boolean" },
      "max-node-bytes": { type: "string" },
    },
    help: [
      ["--type <type>", "only nodes of this type"],
      ["--out <file>", "write to a new file (default stdout; never inside the input or the store)"],
      ["--force", "overwrite an existing --out file"],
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
      if (flags.force && flags.out === undefined) throw new UsageError("--force needs --out")
      return withStore(ctx, async (opened) => {
        const result = await writeExport(opened, {
          type: flags.type as string | undefined,
          maxBytes,
          out: (flags.out as string | undefined) ?? null,
          force: flags.force === true,
          stdout: ctx.io.stdout,
          warn: (message) => ctx.err(`warning: ${message}\n`),
        })
        if (result.file) ctx.err(`wrote ${num(result.lines)} nodes to ${result.file}\n`)
        return EXIT.OK
      })
    },
  },

  check: {
    usage: "check <input>",
    summary: "the store's consistency: files, index and record headers (--decode: values too)",
    options: {
      decode: { type: "boolean" },
      strict: { type: "boolean" },
      "max-issues": { type: "string" },
    },
    help: [
      ["--decode", "also read every value and compare it with the index"],
      ["--strict", "warnings fail too (exit 1)"],
      ["--max-issues <n>", "node ids listed per issue (default 100)"],
    ],
    positionals: [1, 1],
    store: true,
    run(ctx) {
      const { flags } = ctx
      const maxIds = integer(flags, "max-issues", 1) ?? 100
      return withStore(
        ctx,
        (opened) => {
          const report = check(opened, { decode: flags.decode === true, maxIds })
          if (ctx.json) ctx.print(report)
          else ctx.out(formatCheck(report))
          return !report.ok || (flags.strict && report.warnings) ? EXIT.PROBLEM : EXIT.OK
        },
        "opening",
      )
    },
  },

  extract: {
    usage: "extract <archive> <dir>",
    summary: "extract an archive's store files once (to run several commands on them)",
    options: {
      force: { type: "boolean" },
      json: { type: "boolean" },
      "max-extract-size": { type: "string" },
    },
    help: [
      ["--force", "use <dir> when it exists and is empty"],
      ["--json", "machine output on stdout"],
      ["--max-extract-size <n>", "the most bytes extracted (default 8g)"],
    ],
    positionals: [2, 2],
    store: false,
    async run(ctx) {
      const [archive, dir] = ctx.args as [string, string]
      const maxBytes = maxExtractBytes(ctx.flags)
      const resolved = resolveStoreInput(path.resolve(archive))
      if (!resolved.archive)
        throw new OpenError(
          "ARCHIVE",
          `${archive}: not an archive (.tar, .tar.gz/.tgz or .zip); the other commands read it as it is`,
        )
      const dest = path.resolve(dir)
      let entries: string[] | null = null
      try {
        entries = fs.readdirSync(dest)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOTDIR") throw new OpenError("ARCHIVE", `${dir}: not a directory`)
        if (code !== "ENOENT") throw error
      }
      if (entries && entries.length)
        throw new OpenError("ARCHIVE", `${dir}: the directory is not empty`)
      if (entries && !ctx.flags.force)
        throw new OpenError(
          "ARCHIVE",
          `${dir}: the directory exists (--force uses it when it is empty)`,
        )
      const result = await extractArchive(resolved.archive, dest, { maxBytes })
      let store = false
      try {
        store =
          resolveStoreInput(dest, { deep: true }).hits?.some((h) => h.kind === "logfile") ?? false
      } catch {}
      if (!store)
        throw result.skipped.some((s) => /(^|[\\/])nodes\.sqlite$/.test(s.name))
          ? new OpenError(
              "SQLITE",
              `${archive}: the archive holds a SQLite node store: ${SQLITE_MESSAGE}`,
            )
          : new OpenError(
              "NOT_A_STORE",
              `${archive}: the archive holds no logfile store (${num(result.files.length)} files extracted to ${dest})`,
            )
      if (ctx.json) ctx.print({ dir: dest, files: result.files, skipped: result.skipped })
      else {
        ctx.out(
          `extracted ${num(result.files.length)} files (${bytes(result.bytes)}) to ${dest}; inspect it with ${NAME} stats ${dir}\n`,
        )
        if (result.skipped.length) {
          const reasons = new Map<string, number>()
          for (const s of result.skipped) reasons.set(s.reason, (reasons.get(s.reason) ?? 0) + 1)
          ctx.err(
            `skipped ${num(result.skipped.length)} members: ${[...reasons]
              .map(([reason, n]) => `${num(n)} ${reason}`)
              .join(", ")}\n`,
          )
        }
      }
      return EXIT.OK
    },
  },

  mcp: {
    usage: "mcp [<input>]",
    summary: "an MCP server on stdio for coding agents (read-only tools)",
    options: { core: { type: "string" }, "no-open-tool": { type: "boolean" } },
    help: [
      ["--core <dir>", "load little-gatsby from this installation"],
      ["--no-open-tool", "no tool to open another store (pinned to <input>)"],
    ],
    positionals: [0, 1],
    store: false,
    async run(ctx) {
      // stdout belongs to JSON-RPC: everything else goes to stderr (before anything is loaded)
      console.log = console.info = console.debug = console.error
      const input = ctx.args[0]
      if (ctx.flags["no-open-tool"] && input === undefined)
        throw new UsageError("--no-open-tool needs an <input> (the store the server is pinned to)")
      const { runMcp } = await import("./mcp")
      return runMcp(input, {
        core: ctx.flags.core as string | undefined,
        openTool: !ctx.flags["no-open-tool"],
      })
    },
  },
}

/** a port that could not be listened on (exit 1) */
class ServeError extends Error {}

function maxExtractBytes(flags: Flags): number {
  const text = flags["max-extract-size"]
  if (text === undefined) return DEFAULT_MAX_EXTRACT_BYTES
  const size = typeof text === "string" ? parseSize(text) : null
  if (size === null || size < 1)
    throw new UsageError(`--max-extract-size takes bytes, e.g. 512m or 8g (got ${String(text)})`)
  return size
}

/** an error: {"error"} on stdout with --json, a message on stderr */
function fail(ctx: Context, code: string, message: string) {
  if (ctx.json) ctx.print({ error: { code, message } })
  ctx.err(`error: ${message}\n`)
}

// ---- help ---------------------------------------------------------------------------------------

function columns(rows: [string, string][], indent = "  "): string {
  const width = Math.max(...rows.map(([k]) => k.length))
  return rows.map(([k, v]) => `${indent}${k.padEnd(width)}  ${v}`).join("\n") + "\n"
}

export const USAGE = `${NAME} ${pkg.version}: inspect a little-gatsby logfile node datastore saved on disk, read-only

Usage: ${NAME} <command> <input> [flags]

<input> is a site, its .cache directory, a logfile store directory or file, or a .tar,
.tar.gz/.tgz or .zip archive of one (read from a temporary copy). Nothing is written to it: the
store is read as the last persist left it.

Commands:
${columns(Object.values(COMMANDS).map((c) => [c.usage, c.summary]))}
Flags of the commands that read a store:
${columns([...STORE_HELP, ["-h, --help", "a command's flags"]])}
Exit codes: 0 ok; 1 a problem found (check errors, no such node or path); 2 the input could not be
opened; 64 a usage error; 130 / 143 interrupted (SIGINT / SIGTERM).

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
    (flags.length ? `\nFlags:\n${columns(flags)}` : "") +
    (name === "mcp"
      ? `\nE.g. claude mcp add lg-datastore -- npx ${NAME} mcp ./staging-cache\n`
      : "")
  )
}

// ---- main ---------------------------------------------------------------------------------------

/** runs the command line (without node and the script); resolves with the exit code */
export async function main(argv: string[], io: Partial<CliIo> = {}): Promise<number> {
  const cli: CliIo = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    signals: io.signals ?? true,
    tmpDir: io.tmpDir,
  }
  const out = (text: string) => void cli.stdout.write(text)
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
    if (jsonAsked && (command.store || name === "extract"))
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
        maxExtractBytes: maxExtractBytes(flags),
        tmpDir: cli.tmpDir,
        warn: (message) => err(`${message}\n`),
      }),
  }

  // (serve stops its server first; the others clean up and exit)
  const handlers = new Map<string, () => void>()
  if (cli.signals && name !== "serve")
    for (const [signal, n] of Object.entries(SIGNALS)) {
      const handler = () => {
        closeAllOffline()
        process.exit(128 + n)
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
    if (error instanceof ExportError) {
      fail(ctx, "EXPORT", error.message)
      return EXIT.OPEN
    }
    if (error instanceof QueryError) {
      fail(ctx, error.code, error.message)
      return error.code === "BAD_INPUT" ? EXIT.USAGE : EXIT.PROBLEM
    }
    if (error instanceof ServeError) {
      fail(ctx, "SERVE", error.message)
      return EXIT.PROBLEM
    }
    if (json)
      ctx.print({ error: { code: "ERROR", message: String((error as Error)?.message ?? error) } })
    err(`${(error as Error)?.stack ?? String(error)}\n`)
    return EXIT.PROBLEM
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}
