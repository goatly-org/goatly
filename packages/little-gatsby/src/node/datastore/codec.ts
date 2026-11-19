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
