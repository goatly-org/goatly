import { Packr } from "msgpackr"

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
