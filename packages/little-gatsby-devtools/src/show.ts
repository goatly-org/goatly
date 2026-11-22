import { types } from "node:util"
import { SHOW_LIMITS, type PathSegment, type Shown } from "./protocol"

/**
 * The `Shown` serializer: a node value as the panel shows it (strict JSON, see protocol.ts).
 *
 * Read-only: properties are read through their descriptors (own enumerable data properties only),
 * getters, `toJSON` and the value's own methods are never invoked; built-ins are read through the
 * intrinsic getters of their prototypes.
 */

export interface ShowOptions {
  /** path of the value in the node (the paths of `ref`s start with it) */
  path?: PathSegment[]
  /** first item of the value when it is a container */
  offset?: number
  /** values shown elsewhere already (the value's ancestors when it is shown on its own) */
  seen?: Map<object, PathSegment[]>
  /** values to show at most (default: SHOW_LIMITS.budget) */
  budget?: number
}

export function show(value: unknown, options: ShowOptions = {}): Shown {
  const state: State = {
    seen: new Map(options.seen),
    budget: options.budget ?? SHOW_LIMITS.budget,
  }
  return visit(state, value, options.path ?? [], 0, options.offset ?? 0)
}

interface State {
  seen: Map<object, PathSegment[]>
  budget: number
}

function visit(
  state: State,
  value: unknown,
  path: PathSegment[],
  depth: number,
  offset: number,
): Shown {
  if (typeof value === "object" && value !== null) {
    const ref = state.seen.get(value)
    if (ref) return { t: "ref", path: ref }
  }
  if (state.budget <= 0) return { t: "elided", kind: "budget", preview: describe(value) }
  state.budget--
  if (value === null) return { t: "null" }
  switch (typeof value) {
    case "undefined":
      return { t: "undefined" }
    case "boolean":
      return { t: "bool", v: value }
    case "number":
      return showNumber(value)
    case "bigint":
      return { t: "bigint", v: value.toString() }
    case "string":
      return value.length > SHOW_LIMITS.string
        ? { t: "str", v: value.slice(0, SHOW_LIMITS.string), len: value.length }
        : { t: "str", v: value, len: value.length }
    case "symbol":
      return { t: "other", v: String(value) }
    case "function":
      return { t: "other", v: describe(value) }
  }
  const object = value as object
  if (types.isProxy(object)) return { t: "other", v: "Proxy" }
  if (depth > SHOW_LIMITS.depth) return { t: "elided", kind: "depth", preview: describe(object) }
  state.seen.set(object, path)

  if (types.isDate(object)) return { t: "date", v: isoDate(object) }
  if (types.isRegExp(object)) return { t: "regexp", v: regexpString(object) }
  const bytes = bytesOf(object)
  if (bytes)
    return { t: "bytes", ctor: ctorName(object) ?? "Object", len: bytes.length, hex: hex(bytes) }
  if (types.isMap(object)) {
    const map = object as Map<unknown, unknown>
    const size = intrinsic.mapSize.call(map) as number
    const entries: Array<[Shown, Shown]> = []
    let i = 0
    for (const [k, v] of intrinsic.mapEntries.call(map) as IterableIterator<[unknown, unknown]>) {
      if (i >= offset + SHOW_LIMITS.items) break
      if (i >= offset)
        entries.push([
          visit(state, k, [...path, i, 0], depth + 1, 0),
          visit(state, v, [...path, i, 1], depth + 1, 0),
        ])
      i++
    }
    return { t: "map", size, offset, entries, more: rest(size, offset, entries.length) }
  }
  if (types.isSet(object)) {
    const set = object as Set<unknown>
    const size = intrinsic.setSize.call(set) as number
    const items: Shown[] = []
    let i = 0
    for (const v of intrinsic.setValues.call(set) as IterableIterator<unknown>) {
      if (i >= offset + SHOW_LIMITS.items) break
      if (i >= offset) items.push(visit(state, v, [...path, i], depth + 1, 0))
      i++
    }
    return { t: "set", size, offset, items, more: rest(size, offset, items.length) }
  }
  if (isError(object)) {
    const name = dataProperty(object, "name")
    const message = dataProperty(object, "message")
    return {
      t: "error",
      name: typeof name === "string" ? name : (ctorName(object) ?? "Error"),
      message: typeof message === "string" ? message : "",
    }
  }
  if (Array.isArray(object)) {
    const len = dataProperty(object, "length") as number
    const items: Shown[] = []
    for (let i = offset; i < len && i < offset + SHOW_LIMITS.items; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(object, i)
      items.push(
        !descriptor
          ? { t: "other", v: "<empty>" }
          : "value" in descriptor
            ? visit(state, descriptor.value, [...path, i], depth + 1, 0)
            : { t: "other", v: accessor(descriptor) },
      )
    }
    return { t: "arr", len, offset, items, more: rest(len, offset, items.length) }
  }
  const keys = Object.keys(object)
  const entries: Array<[string, Shown]> = []
  for (let i = offset; i < keys.length && i < offset + SHOW_LIMITS.items; i++) {
    const key = keys[i]!
    const descriptor = Object.getOwnPropertyDescriptor(object, key)
    entries.push([
      key,
      !descriptor
        ? { t: "undefined" }
        : "value" in descriptor
          ? visit(state, descriptor.value, [...path, key], depth + 1, 0)
          : { t: "other", v: accessor(descriptor) },
    ])
  }
  const shown: Extract<Shown, { t: "obj" }> = {
    t: "obj",
    size: keys.length,
    offset,
    entries,
    more: rest(keys.length, offset, entries.length),
  }
  if (!isPlain(object)) shown.ctor = ctorName(object) ?? "Object"
  return shown
}

function rest(size: number, offset: number, shown: number) {
  return Math.max(0, size - offset - shown)
}

function showNumber(value: number): Shown {
  if (Number.isNaN(value)) return { t: "num", special: "NaN" }
  if (value === Infinity) return { t: "num", special: "Infinity" }
  if (value === -Infinity) return { t: "num", special: "-Infinity" }
  if (Object.is(value, -0)) return { t: "num", special: "-0" }
  return { t: "num", v: value }
}

// ---- reading without side effects ---------------------------------------------------------------

const getter = (target: object, key: string) =>
  Object.getOwnPropertyDescriptor(target, key)!.get as (this: unknown) => unknown
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object

/** the built-ins' own getters and methods (an instance may shadow them) */
const intrinsic = {
  dateTime: Date.prototype.getTime,
  dateIso: Date.prototype.toISOString,
  regexpSource: getter(RegExp.prototype, "source"),
  mapSize: getter(Map.prototype, "size"),
  mapEntries: Map.prototype.entries,
  setSize: getter(Set.prototype, "size"),
  setValues: Set.prototype.values,
  viewBuffer: getter(typedArrayPrototype, "buffer"),
  viewOffset: getter(typedArrayPrototype, "byteOffset"),
  viewLength: getter(typedArrayPrototype, "byteLength"),
  dataViewBuffer: getter(DataView.prototype, "buffer"),
  dataViewOffset: getter(DataView.prototype, "byteOffset"),
  dataViewLength: getter(DataView.prototype, "byteLength"),
  bufferLength: getter(ArrayBuffer.prototype, "byteLength"),
  sharedBufferLength: getter(SharedArrayBuffer.prototype, "byteLength"),
}
const regexpFlags: Array<[flag: string, get: (this: unknown) => unknown]> = (
  [
    ["d", "hasIndices"],
    ["g", "global"],
    ["i", "ignoreCase"],
    ["m", "multiline"],
    ["s", "dotAll"],
    ["u", "unicode"],
    ["v", "unicodeSets"],
    ["y", "sticky"],
  ] as const
)
  .filter(([, key]) => Object.getOwnPropertyDescriptor(RegExp.prototype, key)?.get)
  .map(([flag, key]) => [flag, getter(RegExp.prototype, key)])

export function isoDate(date: object): string | null {
  const time = intrinsic.dateTime.call(date)
  return Number.isNaN(time) ? null : intrinsic.dateIso.call(date)
}

export function regexpString(re: object): string {
  let flags = ""
  for (const [flag, get] of regexpFlags) if (get.call(re)) flags += flag
  return `/${intrinsic.regexpSource.call(re) as string}/${flags}`
}

/** the bytes of a Buffer, typed array, DataView or (Shared)ArrayBuffer */
export function bytesOf(value: object): Uint8Array | undefined {
  if (types.isTypedArray(value))
    return new Uint8Array(
      intrinsic.viewBuffer.call(value) as ArrayBufferLike,
      intrinsic.viewOffset.call(value) as number,
      intrinsic.viewLength.call(value) as number,
    )
  if (types.isDataView(value))
    return new Uint8Array(
      intrinsic.dataViewBuffer.call(value) as ArrayBufferLike,
      intrinsic.dataViewOffset.call(value) as number,
      intrinsic.dataViewLength.call(value) as number,
    )
  if (types.isArrayBuffer(value))
    return new Uint8Array(value as ArrayBuffer, 0, intrinsic.bufferLength.call(value) as number)
  if (types.isSharedArrayBuffer(value))
    return new Uint8Array(
      value as SharedArrayBuffer,
      0,
      intrinsic.sharedBufferLength.call(value) as number,
    )
  return undefined
}

function hex(bytes: Uint8Array) {
  let out = ""
  for (let i = 0; i < bytes.length && i < 64; i++) out += bytes[i]!.toString(16).padStart(2, "0")
  return out
}

/** a data property of the object or its prototypes (accessors are not invoked) */
export function dataProperty(object: object, key: string): unknown {
  for (let o: object | null = object; o; o = Object.getPrototypeOf(o) as object | null) {
    if (types.isProxy(o)) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(o, key)
    if (descriptor) return "value" in descriptor ? descriptor.value : undefined
  }
  return undefined
}

/** the name of the object's constructor (undefined: none found) */
function ctorName(object: object): string | undefined {
  const ctor = dataProperty(object, "constructor")
  if (typeof ctor !== "function") return undefined
  const name = dataProperty(ctor, "name")
  return typeof name === "string" && name ? name : undefined
}

export function isPlain(object: object) {
  const proto = Object.getPrototypeOf(object) as object | null
  return proto === null || proto === Object.prototype
}

export function isError(object: object) {
  if (types.isNativeError(object)) return true
  for (let o = Object.getPrototypeOf(object) as object | null; o; o = Object.getPrototypeOf(o))
    if (o === Error.prototype) return true
  return false
}

function accessor(descriptor: PropertyDescriptor) {
  return descriptor.get && descriptor.set
    ? "[Getter/Setter]"
    : descriptor.get
      ? "[Getter]"
      : "[Setter]"
}

/** a short description, e.g. `Array(3)`, `Post {5}`, `Map(2)` */
export function describe(value: unknown): string {
  if (typeof value === "function") {
    const name = dataProperty(value, "name")
    return typeof name === "string" && name ? `function ${name}` : "function"
  }
  if (typeof value === "string")
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)
  if (typeof value === "bigint") return `${value}n`
  if (typeof value !== "object" || value === null) return String(value)
  if (types.isProxy(value)) return "Proxy"
  if (types.isDate(value)) return `Date ${isoDate(value) ?? "Invalid Date"}`
  if (types.isRegExp(value)) return regexpString(value)
  const bytes = bytesOf(value)
  if (bytes) return `${ctorName(value) ?? "Object"}(${bytes.length})`
  if (types.isMap(value)) return `Map(${intrinsic.mapSize.call(value) as number})`
  if (types.isSet(value)) return `Set(${intrinsic.setSize.call(value) as number})`
  if (isError(value)) {
    const name = dataProperty(value, "name")
    return typeof name === "string" ? name : "Error"
  }
  if (Array.isArray(value)) return `Array(${dataProperty(value, "length") as number})`
  const size = Object.keys(value).length
  return isPlain(value) ? `{${size}}` : `${ctorName(value) ?? "Object"} {${size}}`
}
