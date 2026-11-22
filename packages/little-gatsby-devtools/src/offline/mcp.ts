import type { DevframeDefinition, DevframeNodeContext } from "devframe"
import { createMcpServer } from "devframe/adapters/mcp"
import pkg from "../../package.json" with { type: "json" }
import type { NodesQuery, PathSegment } from "../protocol"
import { check } from "./check"
import { OpenError } from "./errors"
import { openOffline, type OfflineStore } from "./open"
import { getNode, nodes, stats } from "./queries"

// The MCP server of a saved logfile store (stdio): read-only tools for coding agents, over the
// queries the CLI uses. stdout carries JSON-RPC only: diagnostics go to stderr.

/** the tool id prefix: `lg-datastore:stats` is the MCP tool `lg-datastore_stats` */
const PREFIX = "lg-datastore"

export const SERVER_NAME = "little-gatsby-datastore"

/** bounds of the tools' inputs (a result stays near 1 MB at most) */
export const LIMITS = {
  /** rows of a nodes page */
  page: 200,
  defaultPage: 50,
  /** bytes of a node value's JSON */
  minBytes: 1024,
  maxBytes: 1024 * 1024,
  defaultBytes: 64 * 1024,
} as const

export const INSTRUCTIONS = `Read-only inspector of a little-gatsby logfile node datastore saved on disk (the persisted state, as the last build saved it). Call ${PREFIX}_stats first. Lists are paged (nodes: limit <= ${LIMITS.page}); node values are JSON cut at maxBytes (truncated: true): narrow with path. ${PREFIX}_check reports inconsistencies. Nothing here writes to the store.`

type Args = Record<string, unknown>

/** a number clamped to [min, max] (default: fallback); anything else is left to the handlers */
function clamp(value: unknown, min: number, max: number, fallback: number): unknown {
  if (value === undefined || value === null) return fallback
  return typeof value === "number" ? Math.min(max, Math.max(min, value)) : value
}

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

/** pretty JSON (devframe sends a string result as it is) */
const out = (value: unknown) => JSON.stringify(value, null, 2)

/** a node: index entry, record, and its value (or the part at `path`) as JSON */
function node(target: OfflineStore, args: Args) {
  const input = target.source.input
  const id = args.id as string
  const maxBytes = clamp(args.maxBytes, LIMITS.minBytes, LIMITS.maxBytes, LIMITS.defaultBytes)
  const result = getNode(target, id, {
    path: args.path as PathSegment[],
    maxBytes: maxBytes as number,
  })
  if (!result) return out({ input, found: false, id })
  const { json, ...meta } = result
  if (result.truncated) return out({ input, found: true, ...meta, json })
  return out({ input, found: true, ...meta, value: JSON.parse(json!) as unknown })
}

interface Tool {
  name: string
  title: string
  description: string
  inputSchema: unknown
  run: (args: Args) => unknown
}

function tools(target: OfflineStore): Tool[] {
  const input = target.source.input
  return [
    {
      name: "stats",
      title: "Store summary",
      description:
        "Where the store comes from (source: input, archive, writer version, whether the last build persisted, unpersisted bytes, notes), node and type counts, and the logfile store's bytes, garbage, index log, structures and files.",
      inputSchema: object({}),
      run: () => out(stats(target)),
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
      run: (args) => {
        const limit = clamp(args.limit, 1, LIMITS.page, LIMITS.defaultPage)
        return out({ input, ...nodes(target, { ...args, limit } as NodesQuery) })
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
      run: (args) => node(target, args),
    },
    {
      name: "check",
      title: "Check the store",
      description:
        "Checks the store's consistency (reads only): unpersisted data and leftover files, the index and record headers (bounds, overlaps, header fields, live bytes, parents) and, with decode: true, every value (decodes, agrees with the index, children, counters, owners). ok: no errors; issues by code with their first ids (count: all cases).",
      inputSchema: object({
        decode: { type: "boolean", default: false, description: "also read every value" },
      }),
      run: (args) => out({ input, ...check(target, { decode: args.decode === true }) }),
    },
  ]
}

const log = (message: string) => process.stderr.write(`little-gatsby-devtools mcp: ${message}\n`)

/** the devframe of the MCP server: agent tools only, all read-only */
export function createMcpDefinition(target: OfflineStore): DevframeDefinition {
  return {
    id: PREFIX,
    name: "little-gatsby datastore",
    version: pkg.version,
    packageName: pkg.name,
    homepage: pkg.homepage,
    description: "Read-only MCP tools over a little-gatsby logfile node datastore saved on disk",
    capabilities: { build: false },
    setup(ctx: DevframeNodeContext) {
      for (const tool of tools(target))
        ctx.agent.registerTool({
          id: `${PREFIX}:${tool.name}`,
          title: tool.title,
          description: tool.description,
          safety: "read",
          inputSchema: tool.inputSchema,
          // (the handlers check the arguments: errors read "BAD_INPUT: …", "NOT_FOUND: …")
          handler: async (args: unknown) => tool.run((args ?? {}) as Args),
        })
    },
  }
}

/**
 * Serves the MCP server over stdio until stdin closes, then closes the store (and removes its temp
 * dir). Resolves with the exit code: 0, or 2 (the input could not be opened).
 */
export async function runMcp(input: string, options: { core?: string } = {}): Promise<number> {
  // (stdout is the JSON-RPC stream: a stray console.log would corrupt it)
  const saved = { log: console.log, info: console.info, debug: console.debug }
  console.log = console.info = console.debug = console.error
  let target: OfflineStore | undefined
  try {
    try {
      target = await openOffline(input, { core: options.core })
    } catch (error) {
      if (!(error instanceof OpenError)) throw error
      log(`${error.code}: ${error.message}`)
      return 2
    }
    const closed = new Promise<void>((resolve) => {
      process.stdin.once("end", resolve)
      process.stdin.once("close", resolve)
    })
    const handle = await createMcpServer(createMcpDefinition(target), {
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
    target?.close()
    Object.assign(console, saved)
  }
}
