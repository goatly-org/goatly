import { createRequire } from "node:module"
import { isNativeAccelerationEnabled, Packr, RESET_BUFFER_MODE } from "msgpackr"
import { isBun } from "../utils/runtime"

/**
 * How nodes are encoded, by the built-in logfile datastore and by the
 * SQLite package, so a node has the same values whichever store holds it.
 *
 * msgpackr with its structured clone extension: plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`,
 * `BigInt`, typed arrays, `Buffer`s and cyclic references are kept. Class instances lose their
 * prototype, functions are dropped (`undefined`), `-0` and holes in sparse arrays come back as `0`
 * and `undefined`, and a class instance with a `toJSON()` method (e.g. a `URL`) is stored as what
 * that method returns, a plain object keeps its fields (like Gatsby's LMDB store, which encodes
 * nodes with msgpackr too). Decoded `Buffer`s are copies,
 * not views of a (reused) read buffer.
 */
export const NODE_CODEC = {
  structuredClone: true,
  maxSharedStructures: 8160,
  copyBuffers: true,
} as const

/** msgpackr's shared record structures */
export type NodeStructures = {}[]

/**
 * A codec whose shared record structures are stored with the nodes (the logfile store; the
 * SQLite package does the same). Stored structures reach msgpackr only through `load`
 * (`getStructures`): msgpackr marks the structures it loads that way, e.g. the two-byte record ids
 * from the 33rd structure on. Structures passed as the `structures` option are not marked, and nodes
 * that use them can't be decoded after a reload or in a query worker.
 */
export function createStoredNodeCodec(options: {
  /**
   * The stored structures, called when msgpackr needs them (a query worker reads them again: the
   * main thread may have added some). The writer returns a copy of its current list.
   */
  load: () => NodeStructures
  /** called with all structures when new ones were added; false: they can't be saved (read-only) */
  save: (structures: NodeStructures) => boolean
}) {
  const codec = new Packr({
    ...NODE_CODEC,
    getStructures: options.load,
    saveStructures: options.save,
  })
  loadStructures(codec)
  return codec
}

/**
 * Loads a codec's stored structures now (packing any value merges them): a decode that has to load
 * them continues with a plain Uint8Array copy of its input, and would return that node's Buffers as
 * Uint8Arrays.
 */
export function loadStructures(codec: Packr) {
  codec.pack(null)
}

/**
 * The shared structures of a structures list (msgpackr also puts a node's own record definitions
 * after them, from index `maxSharedStructures` on): what a store saves and loads.
 */
export function sharedStructures(structures: NodeStructures): NodeStructures {
  return structures.slice(0, Math.min(structures.length, NODE_CODEC.maxSharedStructures))
}

/**
 * Encodes a value into msgpackr's reused output buffer. msgpackr shares that buffer between all its
 * codecs: the bytes are valid until any codec's next `pack()`, so copy them (`PendingBytes`) or
 * decode them right away, before anything else can encode.
 */
export function encodeReused(codec: Packr, value: unknown): Buffer {
  return codec.pack(value, RESET_BUFFER_MODE)
}

const PENDING_BYTES = 1024 * 1024
/**
 * The encoded nodes of writes that are not stored yet, back to back in a buffer that is reused for
 * every batch: `add()` copies a node's bytes (from `encodeReused()`, right after it) and returns a
 * view of the copy, which stays valid until `clear()`, called when the batch is stored. (Keeping
 * msgpackr's own output buffers until then, a new one every few nodes, made the garbage collector
 * promote them, and writes took twice as long.)
 */
export class PendingBytes {
  private buffer = Buffer.allocUnsafeSlow(PENDING_BYTES)
  private used = 0
  private added = 0

  add(bytes: Uint8Array): Buffer {
    if (this.used + bytes.length > this.buffer.length) {
      // a new buffer: the views of the full one keep it (they are valid until clear())
      this.buffer = Buffer.allocUnsafeSlow(Math.max(this.buffer.length * 2, bytes.length))
      this.used = 0
    }
    const at = this.used
    this.buffer.set(bytes, at)
    this.used += bytes.length
    this.added += bytes.length
    return this.buffer.subarray(at, this.used)
  }

  /**
   * The batch should be stored: 32 MB were added since `clear()` (a write that replaces a pending
   * one adds its bytes too, so updating a few nodes many times fills it before the batch is full).
   */
  get full() {
    return this.added >= 32 * PENDING_BYTES
  }

  /** the batch was stored: no view of it is used any more */
  clear() {
    this.used = 0
    this.added = 0
    if (this.buffer.length > 16 * PENDING_BYTES) this.buffer = Buffer.allocUnsafeSlow(PENDING_BYTES)
  }
}

/** a codec with record structures kept in memory (they are not persisted) */
export function createMemoryNodeCodec() {
  return new Packr({ ...NODE_CODEC, structures: [], saveStructures: () => true })
}

/**
 * A codec whose messages carry their own record structures (one `pack()` call can be decoded by any
 * codec with these options): for files that are written and read in one piece.
 */
export function createSelfContainedNodeCodec() {
  return new Packr({ structuredClone: true, copyBuffers: true })
}

/** the largest values createSelfContainedNodeDecoder decodes with msgpackr's no-eval build */
const NO_EVAL_MAX_BYTES = 128 * 1024

/**
 * A decoder for many self-contained messages (the plugin cache: one per value): on Bun, values up
 * to 128 KB are decoded by msgpackr's build without `new Function` – the same format and values.
 * msgpackr compiles a reader for a record structure once it has read three records of it, which
 * pays off for shared structures (the node stores) and large messages, but every self-contained
 * message defines its structures anew. V8 finds the readers in its compilation cache, JSC compiles
 * every one: remark's ASTs (gatsby-transformer-remark) decoded 1.4–3× faster on Bun without them,
 * from 2 to 180 KB (on Node only up to about 3 KB: elsewhere the compiled readers are faster).
 * The no-eval build is given msgpackr's native string extractor (msgpackr-extract, an optional
 * dependency of msgpackr), like msgpackr's default entry: without it, strings are decoded in
 * JavaScript, 5–10× slower for values of many short strings.
 */
export function createSelfContainedNodeDecoder(
  codec: Pick<Packr, "unpack">,
  bun = isBun,
): Pick<Packr, "unpack"> {
  if (!bun) return codec
  // (CommonJS only, and without types of its own: the API is msgpackr's)
  const require = createRequire(import.meta.url)
  const file = require.resolve("msgpackr/unpack-no-eval")
  const noEval = require(file) as typeof import("msgpackr") & {
    setExtractor(extractStrings: unknown): void
  }
  // (unless MSGPACKR_NATIVE_ACCELERATION_DISABLED, or the native module doesn't load)
  if (isNativeAccelerationEnabled && !noEval.isNativeAccelerationEnabled) {
    try {
      noEval.setExtractor(createRequire(file)("msgpackr-extract").extractStrings)
    } catch {}
  }
  const unpackr = new noEval.Unpackr({ structuredClone: true, copyBuffers: true })
  return {
    unpack: (bytes: Uint8Array) =>
      bytes.length <= NO_EVAL_MAX_BYTES ? unpackr.unpack(bytes) : codec.unpack(bytes),
  } as Pick<Packr, "unpack">
}
