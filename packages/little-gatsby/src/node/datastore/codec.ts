import { Packr, RESET_BUFFER_MODE } from "msgpackr"

/**
 * How nodes are encoded, by every built-in datastore (the logfile and memory stores) and by the
 * LMDB and SQLite packages, so a node has the same values whichever store holds it.
 *
 * msgpackr with its structured clone extension: plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`,
 * `BigInt`, typed arrays, `Buffer`s and cyclic references are kept. Class instances lose their
 * prototype, functions are dropped (`undefined`), `-0` and holes in sparse arrays come back as `0`
 * and `undefined`, and an object with a `toJSON()` method is stored as what that method returns
 * (like Gatsby's LMDB store, which encodes nodes with msgpackr too). Decoded `Buffer`s are copies,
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
 * A codec whose shared record structures are stored with the nodes (the logfile store; the LMDB
 * and SQLite packages do the same). Stored structures reach msgpackr only through `load`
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

const POOLED_LENGTH = 64
const POOLED_STRINGS = 100_000
const isPlain = (value: unknown): value is Record<string, unknown> | unknown[] =>
  value !== null &&
  typeof value === "object" &&
  (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)

/**
 * Shares equal strings of up to 64 characters between the decoded nodes a store keeps (types,
 * owners, ids in `children` and `parent`, field values). msgpackr decodes every string anew, and its
 * native decoder returns slices of one string per message: 300k nodes of the benchmark site took 26%
 * less heap with one copy of each string, on Node.js and Bun. Values don't change (strings are
 * immutable).
 */
export class StringPool {
  private readonly strings = new Map<string, string>()

  /** shares the strings of a decoded node's plain objects and arrays, in place */
  intern<T extends object>(node: T): T {
    this.walk(node as Record<string, unknown>, new Set())
    return node
  }

  private walk(value: Record<string, unknown> | unknown[], seen: Set<object>) {
    // (decoded nodes can have cycles)
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (typeof item === "string") {
          if (item.length <= POOLED_LENGTH) value[i] = this.share(item)
        } else if (isPlain(item)) this.walk(item, seen)
      }
      return
    }
    for (const key in value) {
      const item = value[key]
      if (typeof item === "string") {
        if (item.length <= POOLED_LENGTH) value[key] = this.share(item)
      } else if (isPlain(item)) this.walk(item, seen)
    }
  }

  private share(string: string): string {
    const shared = this.strings.get(string)
    if (shared !== undefined) return shared
    // (bounded: strings that don't repeat come and go)
    if (this.strings.size >= POOLED_STRINGS) this.strings.clear()
    // (a copy of its own: a decoded string can be a slice that keeps all strings of its message)
    const own = JSON.parse(JSON.stringify(string)) as string
    this.strings.set(own, own)
    return own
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
