import path from "node:path"
import { ObjectTypeComposer, type SchemaComposer } from "graphql-compose"
import { getDataStore, getNode, nodeTypeOf } from "../datastore"
import { reporter } from "../reporter"
import type { Node } from "../types"
import { isDate } from "./date"
import { slash } from "../utils/paths"

/**
 * Schema inference: derives GraphQL field configs from node data, following
 * Gatsby's rules (Date detection, ___NODE links, File links by relative path,
 * Int/Float merging, conflicting types are skipped, invalid names are proxied).
 */

interface Descriptor {
  string?: number
  date?: number
  int?: number
  float?: number
  boolean?: number
  object?: { count: number; fields: Record<string, Descriptor> }
  array?: { count: number; item: Descriptor }
  relatedNode?: { count: number; ids: Set<string>; isList: boolean; key: string }
  /** first string example and the node it came from (for File inference) */
  example?: { value: string; nodeId: string }
}

const RESERVED = new Set(["id", "parent", "children", "internal", "$loki", "__gatsby_resolved"])

function describeValue(desc: Descriptor, value: unknown, nodeId: string) {
  if (value === null || value === undefined) return
  switch (typeof value) {
    case "string":
      if (value === "") return
      if (isDate(value)) desc.date = (desc.date ?? 0) + 1
      else {
        desc.string = (desc.string ?? 0) + 1
        if (!desc.example) desc.example = { value, nodeId }
      }
      return
    case "number":
      if (Number.isInteger(value) && Math.abs(value) <= 2147483647) desc.int = (desc.int ?? 0) + 1
      else desc.float = (desc.float ?? 0) + 1
      return
    case "boolean":
      desc.boolean = (desc.boolean ?? 0) + 1
      return
    case "object":
      if (value instanceof Date) {
        desc.date = (desc.date ?? 0) + 1
        return
      }
      if (Array.isArray(value)) {
        const nonEmpty = value.filter((v) => v !== null && v !== undefined && v !== "")
        if (nonEmpty.length === 0) return
        desc.array ??= { count: 0, item: {} }
        desc.array.count++
        for (const item of nonEmpty) describeValue(desc.array.item, item, nodeId)
        return
      }
      if (Buffer.isBuffer(value)) return
      {
        const keys = Object.keys(value as object)
        if (keys.length === 0) return
        desc.object ??= { count: 0, fields: {} }
        desc.object.count++
        describeObject(desc.object.fields, value as Record<string, unknown>, nodeId)
      }
  }
}

function describeObject(
  fields: Record<string, Descriptor>,
  obj: Record<string, unknown>,
  nodeId: string,
  isNode = false,
) {
  for (const key in obj) {
    if (isNode && RESERVED.has(key)) continue
    if (key.startsWith("__gatsby")) continue
    const value = obj[key]
    if (key.endsWith("___NODE")) {
      if (value === null || value === undefined || (Array.isArray(value) && value.length === 0))
        continue
      const name = key.slice(0, -"___NODE".length)
      const d = (fields[name] ??= {})
      d.relatedNode ??= { count: 0, ids: new Set(), isList: Array.isArray(value), key }
      d.relatedNode.count++
      for (const id of ([] as unknown[]).concat(value))
        if (typeof id === "string") d.relatedNode.ids.add(id)
      continue
    }
    describeValue((fields[key] ??= {}), value, nodeId)
  }
}

export interface TypeMetadata {
  typeName: string
  fields: Record<string, Descriptor>
  nodeCount: number
  /** parent node types (for childOf) */
  parentTypes: Set<string>
  mediaTypes: Set<string>
  /** the nodes were not read (a `@dontInfer` type): only `nodeCount` is set */
  countOnly?: true
}

/** the types of the parents of a type's nodes (from the store's indexes when it has them) */
export function collectParentTypes(typeName: string): Set<string> {
  const ds = getDataStore()
  const types = new Set<string>()
  if (typeof ds.getNodeIdsByType === "function" && typeof ds.getNodeParent === "function") {
    for (const id of ds.getNodeIdsByType(typeName)) {
      const parent = ds.getNodeParent(id)
      const type = parent ? nodeTypeOf(parent) : undefined
      if (type) types.add(type)
    }
    return types
  }
  for (const node of ds.iterateNodesByType(typeName)) {
    const type = node.parent ? nodeTypeOf(node.parent) : undefined
    if (type) types.add(type)
  }
  return types
}

/**
 * Metadata of a type that is not inferred (`@dontInfer`), without reading its nodes. Like Gatsby
 * (since v3), such a type gets no inferred `childOf` (children fields need `@childOf`) and its
 * nodes' media types are not observed (only `@mimeTypes` counts).
 */
export function countTypeMetadata(typeName: string): TypeMetadata {
  return {
    typeName,
    fields: {},
    nodeCount: getDataStore().countNodes(typeName),
    parentTypes: new Set(),
    mediaTypes: new Set(),
    countOnly: true,
  }
}

export function collectTypeMetadata(typeName: string): TypeMetadata {
  const meta: TypeMetadata = {
    typeName,
    fields: {},
    nodeCount: 0,
    parentTypes: new Set(),
    mediaTypes: new Set(),
  }
  const ds = getDataStore()
  for (const node of ds.iterateNodesByType(typeName)) {
    meta.nodeCount++
    describeObject(meta.fields, node as Record<string, unknown>, node.id, true)
    if (node.parent) {
      // (lazy stores know the type without loading the parent)
      const parentType = ds.getNodeType
        ? ds.getNodeType(node.parent)
        : getNode(node.parent)?.internal.type
      if (parentType) meta.parentTypes.add(parentType)
    }
    if (node.internal.mediaType) meta.mediaTypes.add(node.internal.mediaType)
  }
  return meta
}

const VALID_NAME = /^[_a-zA-Z][_a-zA-Z0-9]*$/
export function createFieldName(key: string): string {
  if (VALID_NAME.test(key)) return key
  let name = key.replace(/[^_a-zA-Z0-9]/g, "_")
  if (/^[0-9]/.test(name)) name = `_${name}`
  return name
}

export function createTypeName(selector: string): string {
  const keys = selector.split(".")
  const suffix = keys
    .slice(1)
    .map((k) => {
      const n = createFieldName(k)
      return n.charAt(0).toUpperCase() + n.slice(1)
    })
    .join("")
  return `${keys[0]}${suffix}`
}

interface InferContext {
  sc: SchemaComposer<any>
  mapping: Record<string, string>
  rootTypeName: string
  warned: Set<string>
}

function kinds(desc: Descriptor): string[] {
  const k: string[] = []
  if (desc.string) k.push("string")
  if (desc.date) k.push("date")
  if (desc.int) k.push("int")
  if (desc.float) k.push("float")
  if (desc.boolean) k.push("boolean")
  if (desc.object) k.push("object")
  if (desc.array) k.push("array")
  if (desc.relatedNode) k.push("relatedNode")
  return k
}

function resolveKind(desc: Descriptor, selector: string, ctx: InferContext): string | undefined {
  let k = kinds(desc)
  if (k.includes("int") && k.includes("float")) k = k.filter((x) => x !== "int")
  if (k.length === 2 && k.includes("date") && k.includes("string")) return "string"
  if (k.length > 1) {
    if (!ctx.warned.has(selector)) {
      ctx.warned.add(selector)
      reporter.warn(
        `There are conflicting field types in your data.\n\n${selector}:\n${k.map((x) => `  - type: ${x}`).join("\n")}\n\nIf you have explicitly defined a type for those nodes, you can ignore this message.`,
      )
    }
    return undefined
  }
  return k[0]
}

function looksLikeRelativeFile(value: string): boolean {
  if (!value || value.length > 1000) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("/") || value.startsWith("#"))
    return false
  if (!/\.[a-z0-9]+$/i.test(value)) return false
  return (
    value.startsWith("./") ||
    value.startsWith("../") ||
    /^[\w-]+(\/[\w.-]+)*\.[a-z0-9]+$/i.test(value)
  )
}

function isFileReference(example: Descriptor["example"]): boolean {
  if (!example || !looksLikeRelativeFile(example.value)) return false
  let node = getNode(example.nodeId)
  while (node && node.internal.type !== "File")
    node = node.parent ? getNode(node.parent) : undefined
  if (!node || typeof node.dir !== "string") return false
  const absolutePath = slash(path.join(node.dir as string, example.value))
  return fileAbsolutePaths().has(absolutePath)
}

/** absolute paths of all File nodes (one scan per inference run instead of one per field) */
let filePathsMemo: { ds: object; count: number; paths: Set<string> } | undefined
function fileAbsolutePaths(): Set<string> {
  const ds = getDataStore()
  const count = ds.countNodes("File")
  if (filePathsMemo && filePathsMemo.ds === ds && filePathsMemo.count === count)
    return filePathsMemo.paths
  const paths = new Set<string>()
  for (const file of ds.iterateNodesByType("File"))
    if (typeof file.absolutePath === "string") paths.add(file.absolutePath)
  filePathsMemo = { ds, count, paths }
  return paths
}

/** forget memoized data (a new inference run) */
export function resetInferenceMemo() {
  filePathsMemo = undefined
}

function scalarFor(kind: string): string | undefined {
  switch (kind) {
    case "string":
      return "String"
    case "date":
      return "Date"
    case "int":
      return "Int"
    case "float":
      return "Float"
    case "boolean":
      return "Boolean"
  }
  return undefined
}

function relatedNodeConfig(desc: NonNullable<Descriptor["relatedNode"]>, ctx: InferContext): any {
  const types = new Set<string>()
  for (const id of desc.ids) {
    const type = nodeTypeOf(id)
    if (type) types.add(type)
  }
  if (types.size === 0) return undefined
  const sorted = [...types].sort()
  let type: any
  if (sorted.length === 1) type = sorted[0]
  else {
    const unionName = `${sorted.join("")}Union`
    type = ctx.sc.getOrCreateUTC(unionName, (utc) => {
      utc.setTypes(sorted as any)
      utc.setResolveType((node: Node) => node.internal.type)
    })
  }
  return {
    type: desc.isList ? [type] : type,
    extensions: { link: { by: "id", from: desc.key } },
  }
}

function fieldConfigFor(
  desc: Descriptor,
  selector: string,
  typeNameForObjects: string,
  ctx: InferContext,
  existingTC?: any,
): any {
  const mapped = ctx.mapping[selector]
  if (mapped) {
    const [linkedType, ...by] = mapped.split(".")
    const isList = !!desc.array
    return {
      type: isList ? [linkedType] : linkedType,
      extensions: { link: { by: by.length ? by.join(".") : "id" } },
    }
  }
  const kind = resolveKind(desc, selector, ctx)
  if (!kind) return undefined
  if (kind === "relatedNode") return relatedNodeConfig(desc.relatedNode!, ctx)
  if (kind === "object") {
    const tc =
      existingTC instanceof ObjectTypeComposer
        ? existingTC
        : ctx.sc.getOrCreateOTC(typeNameForObjects, (t) =>
            t.setExtension("createdFrom", "inference"),
          )
    addInferredFieldsToTC(tc, desc.object!.fields, selector, ctx)
    if (tc.getFieldNames().length === 0) return undefined
    return { type: tc }
  }
  if (kind === "array") {
    const item = fieldConfigFor(desc.array!.item, selector, typeNameForObjects, ctx, existingTC)
    if (!item) return undefined
    return { ...item, type: [item.type] }
  }
  // (like Gatsby: fields of File nodes themselves – e.g. `base` – stay strings)
  if (kind === "string" && !selector.startsWith("File.") && isFileReference(desc.example)) {
    return { type: "File", extensions: { fileByRelativePath: {} } }
  }
  if (kind === "date") return { type: "Date", extensions: { dateformat: {} } }
  return { type: scalarFor(kind) }
}

export function addInferredFieldsToTC(
  tc: ObjectTypeComposer<any, any>,
  fields: Record<string, Descriptor>,
  selectorPrefix: string,
  ctx: InferContext,
) {
  for (const [key, desc] of Object.entries(fields)) {
    const fieldName = createFieldName(key)
    const selector = `${selectorPrefix}.${key}`
    if (tc.hasField(fieldName)) {
      // explicitly defined: only recurse into nested object types to add missing fields
      const ftc = tc.getFieldTC(fieldName)
      if (ftc instanceof ObjectTypeComposer && desc.object && ftc.getExtension("infer") !== false) {
        addInferredFieldsToTC(ftc, desc.object.fields, selector, ctx)
      } else if (
        ftc instanceof ObjectTypeComposer &&
        desc.array?.item.object &&
        ftc.getExtension("infer") !== false
      ) {
        addInferredFieldsToTC(ftc, desc.array.item.object.fields, selector, ctx)
      }
      continue
    }
    const config = fieldConfigFor(desc, selector, createTypeName(selector), ctx)
    if (!config) continue
    if (fieldName !== key) {
      config.extensions = { ...config.extensions, proxy: { from: key } }
    }
    tc.addFields({ [fieldName]: config })
  }
}

export function inferTypeFields(
  sc: SchemaComposer<any>,
  tc: ObjectTypeComposer<any, any>,
  meta: TypeMetadata,
  mapping: Record<string, string>,
) {
  const ctx: InferContext = { sc, mapping, rootTypeName: tc.getTypeName(), warned: new Set() }
  addInferredFieldsToTC(tc, meta.fields, tc.getTypeName(), ctx)
}
