import {
  countNodes,
  getDataStore as getGoatlyDataStore,
  getNode,
  getNodes,
  getNodesByType,
  iterateNodesByType,
  readingAllNodes,
} from "../datastore"
import type { Node } from "../types"

const getTypes = (): string[] => getGoatlyDataStore().getTypes()

/**
 * `require("gatsby/dist/datastore")`: Gatsby's internal node store module, which some source
 * plugins read directly instead of going through `getNodes()` / `getNodesByType()`.
 * gatsby-source-contentful does (its backreferences.js walks `getDataStore().getTypes()` and
 * `iterateNodesByType()` to find the nodes it created in an earlier run, on a cached build).
 *
 * Gatsby's store returns a `GatsbyIterable` from `iterateNodes*`: an iterable that can be iterated
 * any number of times (each iteration starts over) and has array-like helpers. goatly's stores
 * return a one-shot generator, so plugins get the same kind of wrapper here: contentful takes
 * `slice(0, 1)` to look at the first node of a type and then loops over all of them, which would
 * skip the first node of a generator. The helpers here are `slice`, `map`, `filter`, `concat` and
 * `forEach` (not Gatsby's `deduplicate` and sorted-merge helpers, which its query engine uses).
 *
 * Only the reading side of Gatsby's `IDataStore` is provided. Writing goes through actions.
 */
export class GatsbyIterable<T> implements Iterable<T> {
  constructor(private readonly source: Iterable<T> | (() => Iterable<T>)) {}

  [Symbol.iterator](): Iterator<T> {
    const source = typeof this.source === "function" ? this.source() : this.source
    return source[Symbol.iterator]()
  }

  concat<U>(other: Iterable<U>): GatsbyIterable<T | U> {
    return new GatsbyIterable<T | U>(() => concat(this, other))
  }

  map<U>(fn: (entry: T, index: number) => U): GatsbyIterable<U> {
    return new GatsbyIterable(() => map(this, fn))
  }

  filter(predicate: (entry: T) => unknown): GatsbyIterable<T> {
    return new GatsbyIterable(() => filter(this, predicate))
  }

  slice(start: number, end?: number): GatsbyIterable<T> {
    if ((typeof end === "number" && end < start) || start < 0)
      throw new Error(`Both arguments must not be negative and end must be greater than start`)
    return new GatsbyIterable(() => slice(this, start, end))
  }

  forEach(fn: (entry: T, index: number) => unknown): void {
    let i = 0
    for (const entry of this) fn(entry, i++)
  }
}

function* concat<T, U>(source: Iterable<T>, other: Iterable<U>) {
  yield* source
  yield* other
}
function* map<T, U>(source: Iterable<T>, fn: (entry: T, index: number) => U) {
  let i = 0
  for (const entry of source) yield fn(entry, i++)
}
function* filter<T>(source: Iterable<T>, predicate: (entry: T) => unknown) {
  for (const entry of source) if (predicate(entry)) yield entry
}
function* slice<T>(source: Iterable<T>, start: number, end?: number) {
  let i = 0
  for (const entry of source) {
    if (end !== undefined && i >= end) return
    if (i++ >= start) yield entry
  }
}

const dataStore = {
  getNode: (id: string) => getNode(id),
  getTypes: () => getTypes(),
  countNodes: (typeName?: string) => countNodes(typeName),
  iterateNodes: () =>
    new GatsbyIterable<Node>(() => {
      readingAllNodes("getDataStore().iterateNodes()")
      return getGoatlyDataStore().iterateNodes()
    }),
  iterateNodesByType: (typeName: string) =>
    new GatsbyIterable<Node>(() => iterateNodesByType(typeName)),
  ready: () => Promise.resolve(),
}

/** Gatsby's `getDataStore()`: the (reading) store API over goatly's current node store. */
export function getDataStore() {
  return dataStore
}

export { countNodes, getNode, getNodes, getNodesByType, getTypes }
