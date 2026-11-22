import type { DevframeDefinition, DevframeNodeContext } from "devframe"
import { createMcpServer } from "devframe/adapters/mcp"
import pkg from "../../package.json" with { type: "json" }
import type { PathSegment } from "../protocol"
import { check } from "./check"
import { OpenError } from "./errors"
import { openOffline, type OfflineStore } from "./open"
import { find, getNode, nodes, QueryError, stats, types, type FindCondition } from "./queries"

// The MCP server of a saved logfile store (stdio): read-only tools for coding agents on a dedicated
// devframe definition (no panel RPCs, no poller), over the queries the CLI uses. stdout carries
// JSON-RPC only: diagnostics go to stderr.

export interface McpOptions {
  /** load `little-gatsby/node` from this installation */
  core?: string
  /** register the open tool (false: pinned to the input) */
  openTool: boolean
}

/** the tool id prefix: `lg-datastore:stats` is the MCP tool `lg-datastore_stats` */
const PREFIX = "lg-datastore"

export const SERVER_NAME = "little-gatsby-datastore"

const HOMEPAGE = "https://github.com/Pyrax/little-gatsby/tree/main/packages/little-gatsby-devtools"

/** bounds of the tools' inputs and results (a result stays near 1 MB at most) */
export const LIMITS = {
  /** rows of a nodes page */
  page: 200,
  defaultPage: 50,
  /** bytes of a node value's JSON */
  minBytes: 1024,
  maxBytes: 1024 * 1024,
  defaultBytes: 64 * 1024,
  /** files listed by stats */
  files: 50,
  /** matches of find */
  matches: 100,
  defaultMatches: 20,
  /** nodes find reads */
  defaultScan: 100_000,
  /** milliseconds find reads for */
  findMs: 10_000,
  /** ids listed per issue by check */
  issueIds: 20,
} as const

export const INSTRUCTIONS = `Read-only inspector of a little-gatsby logfile node datastore saved on disk (the persisted state, as the last build saved it). Call ${PREFIX}_stats first. Lists are paged (nodes: limit <= ${LIMITS.page}); node values are JSON cut at maxBytes (truncated: true): narrow with path. find reads node values within maxScan nodes and ${LIMITS.findMs / 1000} s (complete: false when it stopped early). ${PREFIX}_check reports inconsistencies. Nothing here writes to the store.`

/** the store the tools read (the open tool replaces it) */
export interface McpState {
  current: OfflineStore | null
}

// ---- inputs (the JSON Schemas are advertised; devframe does not enforce them) -------------------

class BadInput extends Error {}

function badInput(message: string): never {
  throw new BadInput(message)
}

type Args = Record<string, unknown>

function argsOf(args: unknown, keys: readonly string[], what = "arguments"): Args {
  if (args === undefined || args === null) return {}
  if (typeof args !== "object" || Array.isArray(args)) badInput(`${what} must be an object`)
  for (const key of Object.keys(args))
    if (!keys.includes(key))
      badInput(`unknown argument "${key}" (expected: ${keys.join(", ") || "none"})`)
  return args as Args
}

function str(args: Args, key: string, required = false): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) {
    if (required) badInput(`${key} is required`)
    return undefined
  }
  if (typeof value !== "string") badInput(`${key} must be a string`)
  if (required && !value) badInput(`${key} must not be empty`)
  return value
}

/** an integer argument, clamped to [min, max] */
function int(args: Args, key: string, min: number, max: number, fallback: number): number {
  const value = args[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    badInput(`${key} must be an integer`)
  return Math.min(max, Math.max(min, value))
}

function bool(args: Args, key: string): boolean {
  const value = args[key]
  if (value === undefined || value === null) return false
  if (typeof value !== "boolean") badInput(`${key} must be a boolean`)
  return value
}

function pathArg(value: unknown, key: string): PathSegment[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) badInput(`${key} must be an array of keys and indexes`)
  for (const segment of value)
    if (
      typeof segment !== "string" &&
      !(typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0)
    )
      badInput(`a segment of ${key} must be a string or an integer >= 0`)
  return value as PathSegment[]
}

function whereArg(value: unknown): FindCondition[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) badInput("where must be an array")
  return value.map((item, i) => {
    const clause = argsOf(item, ["path", "equals", "contains"], `where[${i}]`)
    if (clause.path === undefined) badInput(`where[${i}].path is required`)
    const condition: FindCondition = { path: pathArg(clause.path, `where[${i}].path`) }
    if ("equals" in clause) condition.equals = clause.equals
    const contains = str(clause, "contains")
    if (contains !== undefined) condition.contains = contains
    if (!("equals" in condition) && contains === undefined)
      badInput(`where[${i}] needs equals or contains`)
    return condition
  })
}

// ---- schemas ------------------------------------------------------------------------------------

const PATH_SCHEMA = {
  type: "array",
  items: { anyOf: [{ type: "string" }, { type: "integer", minimum: 0 }] },
  description:
    'keys and indexes into the node value, e.g. ["internal", "type"] or ["children", 0] (a Map: the entry index, then 0 for its key or 1 for its value)',
}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
})

// ---- tools --------------------------------------------------------------------------------------

/** pretty JSON (devframe sends a string result as it is) */
const out = (value: unknown) => JSON.stringify(value, null, 2)

function opened(state: McpState): OfflineStore {
  if (!state.current) throw new Error(`NO_STORE: no store open: call ${PREFIX}_open`)
  return state.current
}

function summary(target: OfflineStore) {
  const result = stats(target)
  if (!result.logfile || result.logfile.files.length <= LIMITS.files) return result
  const { files } = result.logfile
  return {
    ...result,
    logfile: { ...result.logfile, files: files.slice(0, LIMITS.files), filesTotal: files.length },
  }
}

/** a node: index entry, record, and its value (or the part at `path`) as JSON */
function node(target: OfflineStore, args: Args) {
  const id = str(args, "id", true)!
  const path = pathArg(args.path, "path")
  const maxBytes = int(args, "maxBytes", LIMITS.minBytes, LIMITS.maxBytes, LIMITS.defaultBytes)
  const input = target.source.input
  const result = getNode(target, id, { path, maxBytes })
  if (!result) return out({ input, found: false, id })
  const { json, ...meta } = result
  if (result.truncated)
    return out({ input, found: true, ...meta, json: cutEscaped(json!, maxBytes) })
  // (the complete value embedded as it is: not re-indented, so the result stays near maxBytes)
  const placeholder = "\u0000value\u0000"
  return out({ input, found: true, ...meta, value: placeholder }).replace(
    JSON.stringify(placeholder),
    () => json!,
  )
}

/** `json` cut so that it takes at most `maxBytes` as a JSON string */
function cutEscaped(json: string, maxBytes: number): string {
  let s = json
  for (;;) {
    const bytes = Buffer.byteLength(JSON.stringify(s)) - 2
    if (bytes <= maxBytes) return s
    s = s.slice(0, Math.floor((s.length * maxBytes) / bytes))
  }
}

interface Tool {
  name: string
  title: string
  description: string
  inputSchema: unknown
  keys: readonly string[]
  run: (args: Args) => unknown
}

function tools(state: McpState, options: { openTool: boolean; core?: string }): Tool[] {
  const list: Tool[] = [
    {
      name: "stats",
      title: "Store summary",
      description: `Where the store comes from (source: input, archive, writer version, whether the last build persisted, unpersisted bytes, notes), node and type counts, and the logfile store's bytes, garbage, index log, structures and files (at most ${LIMITS.files}; filesTotal when there are more).`,
      inputSchema: object({}),
      keys: [],
      run: () => out(summary(opened(state))),
    },
    {
      name: "types",
      title: "Node types",
      description: "Every node type with its node count, sorted by name.",
      inputSchema: object({}),
      keys: [],
      run: () => {
        const target = opened(state)
        return out({ input: target.source.input, types: types(target) })
      },
    },
    {
      name: "nodes",
      title: "List nodes",
      description: `A page of nodes in insertion order with type, parent, index digest and record offset and size: all nodes, those of a type, or those whose id contains search (case-insensitive; an exact id comes first). limit 1-${LIMITS.page} (default ${LIMITS.defaultPage}).`,
      inputSchema: object({
        type: { type: "string", description: "only nodes of this type" },
        search: { type: "string", description: "a case-insensitive substring of the id" },
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: LIMITS.page, default: LIMITS.defaultPage },
      }),
      keys: ["type", "search", "offset", "limit"],
      run: (args) => {
        const target = opened(state)
        const page = nodes(target, {
          type: str(args, "type"),
          search: str(args, "search"),
          offset: int(args, "offset", 0, Number.MAX_SAFE_INTEGER, 0),
          limit: int(args, "limit", 1, LIMITS.page, LIMITS.defaultPage),
        })
        return out({ input: target.source.input, ...page })
      },
    },
    {
      name: "node",
      title: "Read a node",
      description: `One node: type, owner, index digest and contentDigest, parent, children (missing ones and wrong parents marked), record, and its value or the part at path as JSON (value; when cut at maxBytes: json, a string, and truncated: true). found: false when no node has this id; an error when the path does not exist. maxBytes ${LIMITS.minBytes}-${LIMITS.maxBytes} (default ${LIMITS.defaultBytes}).`,
      inputSchema: object(
        {
          id: { type: "string", minLength: 1, description: "the node id" },
          path: PATH_SCHEMA,
          maxBytes: {
            type: "integer",
            minimum: LIMITS.minBytes,
            maximum: LIMITS.maxBytes,
            default: LIMITS.defaultBytes,
          },
        },
        ["id"],
      ),
      keys: ["id", "path", "maxBytes"],
      run: (args) => node(opened(state), args),
    },
    {
      name: "find",
      title: "Find nodes by value",
      description: `Nodes (all, or of a type) whose values match every where clause: the value at path equals a JSON value (equals; Map as object, Set as array, BigInt as string), or contains a text (contains: case-insensitive, in a string or in the JSON of another value). Reads at most maxScan nodes (default ${LIMITS.defaultScan}) for at most ${LIMITS.findMs / 1000} s and returns at most limit matches (1-${LIMITS.matches}, default ${LIMITS.defaultMatches}); complete: false when it stopped before reading every node.`,
      inputSchema: object({
        type: { type: "string", description: "only nodes of this type" },
        where: {
          type: "array",
          items: object(
            {
              path: PATH_SCHEMA,
              equals: { description: "a JSON value the value at path equals" },
              contains: { type: "string", description: "a text the value at path contains" },
            },
            ["path"],
          ),
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: LIMITS.matches,
          default: LIMITS.defaultMatches,
        },
        maxScan: { type: "integer", minimum: 1, default: LIMITS.defaultScan },
      }),
      keys: ["type", "where", "limit", "maxScan"],
      run: (args) => {
        const target = opened(state)
        const result = find(
          target,
          { type: str(args, "type") || undefined, where: whereArg(args.where) },
          {
            limit: int(args, "limit", 1, LIMITS.matches, LIMITS.defaultMatches),
            maxScan: int(args, "maxScan", 1, Number.MAX_SAFE_INTEGER, LIMITS.defaultScan),
            maxMs: LIMITS.findMs,
          },
        )
        return out({ input: target.source.input, ...result })
      },
    },
    {
      name: "check",
      title: "Check the store",
      description: `Checks the store's consistency (reads only): its files (index format, data file length, torn index log, unpersisted data, leftovers), the index and record headers (bounds, overlaps, types, lengths, live bytes, parents) and, with decode: true, every value (decodes, agrees with the index, children, counters, owners). ok: no errors; issues by code with at most ${LIMITS.issueIds} ids each (count: all cases).`,
      inputSchema: object({
        decode: { type: "boolean", default: false, description: "also read every value" },
      }),
      keys: ["decode"],
      run: (args) => {
        const target = opened(state)
        const report = check(target, { decode: bool(args, "decode"), maxIds: LIMITS.issueIds })
        return out({ input: target.source.input, ...report })
      },
    },
  ]
  if (options.openTool)
    list.unshift({
      name: "open",
      title: "Open a store",
      description:
        "Opens a saved logfile store read-only as the store of the other tools (the previous one is closed): a site, its .cache directory, a store directory or its index file, or a .tar, .tar.gz/.tgz or .zip of one (extracted into a temporary directory). A relative path is resolved against the server's working directory. Returns what stats returns.",
      inputSchema: object(
        {
          path: {
            type: "string",
            minLength: 1,
            description: "the site, .cache, store directory or archive",
          },
        },
        ["path"],
      ),
      keys: ["path"],
      run: async (args) => {
        const input = str(args, "path", true)!
        // (the open store stays when this fails)
        const next = await openOffline(input, { core: options.core, warn: log })
        const previous = state.current
        state.current = next
        previous?.close()
        return out(summary(next))
      },
    })
  return list
}

const log = (message: string) => process.stderr.write(`little-gatsby-devtools mcp: ${message}\n`)

/** an error as the agent reads it: "CODE: message" */
function coded(error: unknown): unknown {
  if (error instanceof BadInput) return new Error(`BAD_INPUT: ${error.message}`)
  if (error instanceof QueryError || error instanceof OpenError)
    return new Error(`${error.code}: ${error.message}`)
  return error
}

/** the devframe of the MCP server: agent tools only, all read-only */
export function createMcpDefinition(
  state: McpState,
  options: { openTool: boolean; core?: string },
): DevframeDefinition {
  return {
    id: PREFIX,
    name: "little-gatsby datastore",
    version: pkg.version,
    packageName: pkg.name,
    homepage: HOMEPAGE,
    description: "Read-only MCP tools over a little-gatsby logfile node datastore saved on disk",
    capabilities: { build: false },
    setup(ctx: DevframeNodeContext) {
      for (const tool of tools(state, options))
        ctx.agent.registerTool({
          id: `${PREFIX}:${tool.name}`,
          title: tool.title,
          description: tool.description,
          safety: "read",
          inputSchema: tool.inputSchema,
          handler: async (args: unknown) => {
            try {
              return await tool.run(argsOf(args, tool.keys))
            } catch (error) {
              throw coded(error)
            }
          },
        })
    },
  }
}

/**
 * Serves the MCP server over stdio until stdin closes, then closes the store (and removes its temp
 * dir). Resolves with the exit code: 0, 2 (the input could not be opened) or 64 (no input to pin).
 */
export async function runMcp(input: string | undefined, options: McpOptions): Promise<number> {
  if (input === undefined && !options.openTool) {
    log("--no-open-tool needs an <input> to serve")
    return 64
  }
  // (stdout is the JSON-RPC stream: a stray console.log would corrupt it)
  const saved = { log: console.log, info: console.info, debug: console.debug }
  console.log = console.info = console.debug = console.error
  const state: McpState = { current: null }
  try {
    if (input !== undefined) {
      try {
        state.current = await openOffline(input, { core: options.core, warn: log })
      } catch (error) {
        if (!(error instanceof OpenError)) throw error
        log(`${error.code}: ${error.message}`)
        return 2
      }
    }
    const closed = new Promise<void>((resolve) => {
      process.stdin.once("end", resolve)
      process.stdin.once("close", resolve)
    })
    const handle = await createMcpServer(createMcpDefinition(state, options), {
      transport: "stdio",
      exposeSharedState: false,
      serverName: SERVER_NAME,
      serverVersion: pkg.version,
      instructions: INSTRUCTIONS,
    })
    await closed
    await handle.stop()
    return 0
  } finally {
    state.current?.close()
    Object.assign(console, saved)
  }
}
