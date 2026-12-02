/**
 * graphql-js' `inspect` (`jsutils/inspect.js`), which its messages show values with: the engine's
 * messages are graphql-js', so JS values in them (`Op::Inspect`) are shown the same way.
 */
const MAX_ARRAY_LENGTH = 10
const MAX_RECURSIVE_DEPTH = 2

export function inspect(value: unknown, depth = 0): string {
  // (inside `depth` objects: what the engine inspects of a JS value inside its own values)
  return formatValue(value, depth ? Array.from({ length: depth }, () => ({})) : [])
}

function formatValue(value: unknown, seen: unknown[]): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value)
    case "function":
      return value.name ? `[function ${value.name}]` : "[function]"
    case "object":
      return formatObjectValue(value, seen)
    default:
      return String(value)
  }
}

function formatObjectValue(value: object | null, previouslySeen: unknown[]): string {
  if (value === null) return "null"
  if (previouslySeen.includes(value)) return "[Circular]"
  const seen = [...previouslySeen, value]
  if (typeof (value as any).toJSON === "function") {
    const json = (value as any).toJSON()
    if (json !== value) return typeof json === "string" ? json : formatValue(json, seen)
  } else if (Array.isArray(value)) return formatArray(value, seen)
  return formatObject(value, seen)
}

function formatObject(object: object, seen: unknown[]): string {
  const entries = Object.entries(object)
  if (entries.length === 0) return "{}"
  if (seen.length > MAX_RECURSIVE_DEPTH) return "[" + objectTag(object) + "]"
  return "{ " + entries.map(([k, v]) => k + ": " + formatValue(v, seen)).join(", ") + " }"
}

function formatArray(array: unknown[], seen: unknown[]): string {
  if (array.length === 0) return "[]"
  if (seen.length > MAX_RECURSIVE_DEPTH) return "[Array]"
  const len = Math.min(MAX_ARRAY_LENGTH, array.length)
  const remaining = array.length - len
  const items: string[] = []
  for (let i = 0; i < len; ++i) items.push(formatValue(array[i], seen))
  if (remaining === 1) items.push("... 1 more item")
  else if (remaining > 1) items.push(`... ${remaining} more items`)
  return "[" + items.join(", ") + "]"
}

function objectTag(object: object): string {
  const tag = Object.prototype.toString
    .call(object)
    .replace(/^\[object /, "")
    .replace(/]$/, "")
  if (tag === "Object" && typeof (object as any).constructor === "function") {
    const name = (object as any).constructor.name
    if (typeof name === "string" && name !== "") return name
  }
  return tag
}
