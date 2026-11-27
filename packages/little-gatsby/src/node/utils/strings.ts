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

/**
 * A copy of `value` that shares no memory with the string it came from (for strings kept longer
 * than the node they were read from, e.g. the query engine's views and indexes). V8: the slice of a
 * new flat string, one character longer (a third of the time of a JSON round trip). JavaScriptCore
 * keeps the base of such a slice, a JSON round trip copies.
 */
export const detachString: (value: string) => string = isBun
  ? (value) => (value.length < SHARED_FROM ? value : JSON.parse(JSON.stringify(value)))
  : (value) => (value.length < SHARED_FROM ? value : (" " + value).slice(1))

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
