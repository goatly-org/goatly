import crypto, { createHash, type Hash } from "node:crypto"
import objectHash from "node-object-hash"
import { isBun } from "./runtime"

// Same hasher configuration as `gatsby-core-utils` so digests are byte-for-byte compatible.
const hasher = objectHash({
  coerce: false,
  alg: "md5",
  enc: "hex",
  sort: { map: true, object: true, array: false, set: false },
})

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
 * Appends node-object-hash's string of `v` (with the options of `hasher`) to `out`. Plain objects,
 * arrays and primitives are written here, any other value by node-object-hash itself.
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
  out.s += hasher.sort(v)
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

/** Fast non-cryptographic hash for cache keys (not user-facing). */
export function quickHash(input: string | Buffer): string {
  return createHash("sha1").update(input).digest("base64url").slice(0, 20)
}
