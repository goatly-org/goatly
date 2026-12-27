/**
 * Plain data for another process: what can be sent and compared as it is, without the code. Used
 * for what the bundler's child process gets from the main process (see build/bundle-process.ts):
 * plugin options and Babel settings, which may hold functions or class instances.
 */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/**
 * A copy of the plain data in `value`: primitives, plain objects, arrays, Dates and RegExps. What
 * isn't – functions, symbols, class instances (also Maps, Sets and Buffers), and objects already
 * on the path (cycles) – is left out: an object's key is dropped, an array's element becomes
 * `undefined` (the others keep their index). `lossy`: something was left out.
 */
export function plainData(value: unknown): { value: unknown; lossy: boolean } {
  let lossy = false
  const path = new Set<object>()
  const copy = (v: unknown): unknown => {
    if (v === null || v === undefined) return v
    const type = typeof v
    if (type === "string" || type === "number" || type === "boolean" || type === "bigint") return v
    if (type !== "object") {
      lossy = true
      return undefined
    }
    if (v instanceof Date) return new Date(v.getTime())
    if (v instanceof RegExp) return new RegExp(v.source, v.flags)
    const isArray = Array.isArray(v)
    if ((!isArray && !isPlainObject(v)) || path.has(v as object)) {
      lossy = true
      return undefined
    }
    path.add(v as object)
    try {
      if (isArray) return (v as unknown[]).map(copy)
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(v as Record<string, unknown>)) {
        const c = copy(item)
        if (c !== undefined || item === undefined) out[key] = c
      }
      return out
    } finally {
      path.delete(v as object)
    }
  }
  const result = copy(value)
  return { value: result, lossy }
}

/**
 * `object[key]`, unless it is inherited: merging into an inherited object (`Object.prototype` for
 * a key named `__proto__`) would change every object of the process
 */
const ownValue = (object: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(object, key) ? object[key] : undefined

/**
 * `sent` (plain data, see plainData) over `own`: what the sender had wins, what it left out (code)
 * stays as it is here. Objects and arrays are merged by key and index; a value here that isn't
 * plain data (a function, a class instance) stays when the sent one is an object or array – the
 * sender couldn't send it, so that is what the sender left of it.
 */
export function overlayPlainData(own: unknown, sent: unknown): unknown {
  if (sent === undefined) return own
  if (isPlainObject(own) && isPlainObject(sent)) {
    const out: Record<string, unknown> = { ...own }
    for (const [key, item] of Object.entries(sent)) {
      if (key !== "__proto__") out[key] = overlayPlainData(ownValue(own, key), item)
    }
    return out
  }
  if (Array.isArray(own) && Array.isArray(sent))
    return sent.map((item, i) => overlayPlainData(own[i], item))
  const structured = sent !== null && typeof sent === "object" && !(sent instanceof Date)
  const ownIsCode =
    typeof own === "function" ||
    (own !== null &&
      typeof own === "object" &&
      !Array.isArray(own) &&
      !isPlainObject(own) &&
      !(own instanceof Date) &&
      !(own instanceof RegExp))
  if (structured && !(sent instanceof RegExp) && ownIsCode) return own
  return sent
}

/**
 * overlayPlainData, in place: `target`'s objects and arrays are changed, not replaced – code that
 * holds them (e.g. a plugin that kept its options object in onPluginInit) sees the sent values
 */
export function overlayPlainDataInto(target: object, sent: unknown): void {
  const merge = (own: unknown, item: unknown) =>
    (isPlainObject(own) && isPlainObject(item)) || (Array.isArray(own) && Array.isArray(item))
  if (isPlainObject(target) && isPlainObject(sent)) {
    for (const [key, item] of Object.entries(sent)) {
      if (key === "__proto__") continue
      const own = ownValue(target, key)
      if (merge(own, item)) overlayPlainDataInto(own as object, item)
      else target[key] = overlayPlainData(own, item)
    }
  } else if (Array.isArray(target) && Array.isArray(sent)) {
    sent.forEach((item, i) => {
      const own: unknown = target[i]
      if (merge(own, item)) overlayPlainDataInto(own as object, item)
      else target[i] = overlayPlainData(own, item)
    })
    // (the sender has fewer: it removed some)
    target.length = sent.length
  }
}
