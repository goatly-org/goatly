import crypto, { createHash, type Hash } from "node:crypto"
import { isBun } from "./runtime"

// gatsby-core-utils hashes the string that node-object-hash 2 writes for a value (with
// `coerce: false`, and objects' keys and maps' entries sorted, not arrays' or sets' items), and so
// does this module, so that digests are byte-for-byte the same. node-object-hash 3 writes objects
// without a prototype differently, so this module writes the string itself instead of using it.

/** node-object-hash 2's type of an object, by its constructor's name (and "unknown" for others) */
const TYPE_MAP: Record<string, string> = {
  Array: "array",
  Int8Array: "typedarray",
  Uint8Array: "typedarray",
  Uint8ClampedArray: "typedarray",
  Int16Array: "typedarray",
  Uint16Array: "typedarray",
  Int32Array: "typedarray",
  Uint32Array: "typedarray",
  Float32Array: "typedarray",
  Float64Array: "typedarray",
  BigUint64Array: "typedarray",
  BigInt64Array: "typedarray",
  Buffer: "typedarray",
  Map: "map",
  Set: "set",
  Date: "date",
  String: "string",
  Number: "number",
  BigInt: "bigint",
  Boolean: "boolean",
  Object: "object",
}

function typeOf(v: unknown): string {
  if (typeof v !== "object") return typeof v
  if (v === null) return "null"
  if (typeof (v as { toHashableString?: unknown }).toHashableString === "function")
    return "hashable"
  // (as in node-object-hash, a constructor named like a key of Object.prototype, such as
  // "valueOf", finds no stringifier and throws)
  const name = (v as { constructor?: { name?: string } }).constructor?.name ?? "unknown"
  return TYPE_MAP[name] || "unknown"
}

/** node-object-hash 2's string of any value */
const stringify = (v: unknown): string => stringifiers[typeOf(v)]!(v)

const array = (v: unknown[]) => "[" + v.map((item) => stringify(item)).toString() + "]"

/**
 * node-object-hash 2's stringifiers for gatsby-core-utils' options, written with the same
 * operations (`+`, Array#toString, Array#sort) so that unusual values give the same string, or throw
 * the same error.
 */
const stringifiers: Record<string, (v: any) => string> = {
  string: (v: string) => "<:s>:" + v,
  number: (v: number) => "<:n>:" + v,
  bigint: (v: bigint) => "<:bi>:" + v.toString(),
  boolean: (v: boolean) => "<:b>:" + v.toString(),
  symbol: (v: symbol) => "<:smbl>:" + v.toString(),
  undefined: () => "<:undf>",
  null: () => "<:null>",
  function: (v: { name: string; toString(): string }) => "<:func>:" + v.name + "=>" + v.toString(),
  date: (v: Date) => "<:date>:" + v.toISOString(),
  hashable: (v: { toHashableString(): string }) => v.toHashableString(),
  array,
  typedarray: (v: ArrayLike<unknown>) => array(Array.prototype.slice.call(v)),
  set: (v: Set<unknown>) => "<:set>:" + array(Array.from(v)),
  map: (v: Map<unknown, unknown>) => {
    const entries: string[][] = []
    for (const entry of Array.from(v) as unknown[][])
      entries.push([stringify(entry[0]), stringify(entry[1])])
    return "[" + entries.sort().join(";") + "]"
  },
  object: (v: Record<string, unknown>) => {
    const items: string[] = []
    for (const key of Object.keys(v).sort()) items.push(key + ":" + stringify(v[key]))
    return "{" + items.toString() + "}"
  },
  // (the typo "unknonw" is node-object-hash's)
  unknown: (v: { constructor?: { name?: string }; toString?: unknown }) =>
    "<:" +
    (v.constructor?.name ?? "unknonw") +
    ">:" +
    (typeof v.toString === "function" ? v.toString() : "unknown"),
}

// the one-shot hash (Node >= 21.7, Bun) costs less than a Hash object
const md5Hex: (s: string) => string =
  typeof crypto.hash === "function"
    ? (s) => crypto.hash("md5", s)
    : (s) => createHash("md5").update(s).digest("hex")

// on Node a string this long goes to the hash on its own instead of into the object's string
// (which becomes two-byte, and is transcoded to UTF-8 as a whole, once one value is not Latin-1);
// on Bun hashing the whole string at once is faster
const STREAM_MIN_LENGTH = isBun ? Infinity : 2048

/** the part of the string not yet hashed, and the Hash once a long string was streamed */
interface Digest {
  s: string
  hash: Hash | null
}

/**
 * Appends node-object-hash 2's string of `v` to `out`: the same as `stringify`, with plain objects,
 * arrays and primitives written straight into `out`, and long strings streamed into the hash.
 */
function write(out: Digest, v: unknown): void {
  switch (typeof v) {
    case "string":
      if (v.length >= STREAM_MIN_LENGTH) {
        // (md5 is incremental, and the pieces end next to ASCII separators, so surrogate pairs
        // are never split between them)
        out.hash ??= createHash("md5")
        out.hash.update(out.s + "<:s>:")
        out.hash.update(v)
        out.s = ""
      } else out.s += "<:s>:" + v
      return
    case "number":
      out.s += "<:n>:" + v
      return
    case "boolean":
      out.s += v ? "<:b>:true" : "<:b>:false"
      return
    case "undefined":
      out.s += "<:undf>"
      return
    case "object": {
      if (v === null) {
        out.s += "<:null>"
        return
      }
      // (node-object-hash checks toHashableString first, then the constructor's name)
      if (typeof (v as { toHashableString?: unknown }).toHashableString === "function") break
      const ctor = v.constructor
      if (ctor === Object) {
        const keys = Object.keys(v).sort()
        out.s += "{"
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]!
          out.s += (i === 0 ? "" : ",") + key + ":"
          write(out, (v as Record<string, unknown>)[key])
        }
        out.s += "}"
        return
      }
      if (ctor === Array && Array.isArray(v)) {
        out.s += "["
        for (let i = 0; i < v.length; i++) {
          if (i > 0) out.s += ","
          const item: unknown = v[i]
          // (a hole is skipped by Array#map and written as "" by Array#toString)
          if (item !== undefined || i in v) write(out, item)
        }
        out.s += "]"
        return
      }
    }
  }
  out.s += stringify(v)
}

export function createContentDigest(input: unknown): string {
  // (null too: node-object-hash hashes it as "<:null>", like gatsby-core-utils)
  if (typeof input === "object" && !Buffer.isBuffer(input)) {
    const out: Digest = { s: "", hash: null }
    write(out, input)
    return out.hash === null ? md5Hex(out.s) : out.hash.update(out.s).digest("hex")
  }
  return createHash("md5")
    .update(input as string | Buffer)
    .digest("hex")
}

/**
 * Gatsby overrides createContentDigest inside node APIs to strip auto-generated
 * fields from nodes, so that digests stay stable.
 */
export function createNodeContentDigest(node: any): string {
  if (!node?.internal?.type) return createContentDigest(node)
  return createContentDigest({
    ...node,
    internal: {
      ...node.internal,
      contentDigest: undefined,
      owner: undefined,
      fieldOwners: undefined,
      ignoreType: undefined,
      counter: undefined,
    },
    fields: undefined,
  })
}
