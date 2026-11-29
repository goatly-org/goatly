import { isBun } from "./runtime"

/**
 * Strings that msgpackr decodes from nodes are slices of larger strings: its native string
 * extractor (msgpackr-extract, loaded on Node and on Bun) decodes a run of a record's short ASCII
 * strings as one string of up to 6,000 characters and hands out slices of it. V8 keeps a slice of 13
 * or more characters as a reference to that string, JavaScriptCore every substring of 3 or more
 * characters. A structure that outlives the node and keeps one of its strings (an id, a date, a
 * slug) keeps the whole run alive: 1–6 KB per node instead of a few dozen bytes.
 */
const SHARED_FROM = isBun ? 3 : 13

/** (V8: see detachString) */
const internTable: Record<string, unknown> = Object.create(null)

/**
 * `value` without the memory of the string it came from (for strings kept longer than the node they
 * were read from, e.g. the query engine's views and indexes). V8: a property lookup internalizes its
 * key, turning a slice into a reference to a flat copy in the string table, which equal strings
 * share (a type's views and indexes keep the same ids and values many times; 35% less heap kept
 * after the page queries of 200k posts than with a copy of each). JavaScriptCore keeps the base of
 * a slice it atomizes, and of a slice of a new string: a JSON round trip copies.
 */
export const detachString: (value: string) => string = isBun
  ? (value) => (value.length < SHARED_FROM ? value : JSON.parse(JSON.stringify(value)))
  : (value) => {
      if (value.length >= SHARED_FROM) Reflect.has(internTable, value)
      return value
    }

/**
 * A copy of plain data (strings, arrays, plain objects) whose strings share no memory with the ones
 * it came from (see detachString). Other objects (Dates, Buffers, class instances) are kept as they
 * are.
 */
export function detachValue<T>(value: T, depth = 0): T {
  if (typeof value === "string") return detachString(value) as T
  if (value === null || typeof value !== "object" || depth > 64) return value
  if (Array.isArray(value)) return value.map((v) => detachValue(v, depth + 1)) as T
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, unknown> = {}
  for (const key in value) out[key] = detachValue((value as any)[key], depth + 1)
  return out as T
}
