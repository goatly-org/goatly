/**
 * How values are prepared before they are stored (nodes in createNode / createNodeField, plugin
 * cache values in `cache.set`): values without functions, symbols or cycles are stored as they are,
 * others are copied without them first, like in Gatsby.
 */

/**
 * Whether a value has no function, symbol or cycle. Maps, Sets and binary data aren't looked into.
 */
export function isSerializable(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null) return true
  const t = typeof value
  if (t === "function" || t === "symbol") return false
  if (t !== "object") return true
  if (seen.has(value)) return false
  if (value instanceof Date || value instanceof RegExp) return true
  // binary data (Buffers, typed arrays, DataViews, ArrayBuffers) holds only numbers: neither its
  // elements (one by one, tens of MB took seconds and could exhaust a query worker's heap) nor
  // fields of its own (the encoder ignores them) are walked
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return true
  seen.add(value)
  for (const v of Array.isArray(value) ? value : Object.values(value as object)) {
    if (v !== undefined && !isSerializable(v, seen)) return false
  }
  seen.delete(value)
  return true
}

/**
 * A copy without functions and symbols (`undefined` for such a value itself). An object that occurs
 * a second time (a cycle or a shared reference) is dropped, and objects other than arrays, `Date`,
 * `RegExp` and `Buffer` become plain objects of their own enumerable fields.
 */
export function sanitize(value: any, seen = new WeakSet<object>()): any {
  if (value === null || typeof value !== "object") {
    return typeof value === "function" || typeof value === "symbol" ? undefined : value
  }
  if (value instanceof Date || value instanceof RegExp || Buffer.isBuffer(value)) return value
  if (seen.has(value)) return undefined
  seen.add(value)
  if (Array.isArray(value)) return value.map((v) => sanitize(v, seen))
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(value)) {
    const s = sanitize(v, seen)
    if (s !== undefined) out[k] = s
  }
  return out
}
