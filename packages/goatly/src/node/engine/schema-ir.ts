/**
 * The schema as the engine sees it (crate/src/schema.rs in @goatly/wasm): the whole type system –
 * every named type by index, fields with their arguments, return types and resolvers, input
 * types, enum values, directives, descriptions and deprecations – which the engine validates
 * documents against, coerces variables and arguments with, introspects and executes. A field
 * whose resolver is one of goatly's own (`resolverKinds`) runs in the engine, as do the
 * introspection fields (`k: "intro"`); any other resolver is called in JS (`k: "js"`).
 *
 * Values only JS can hold – default values and enum values that aren't plain data – stay here
 * (`jsValues`): the engine asks for them by index.
 */
import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  GraphQLString,
  SchemaMetaFieldDef,
  TypeMetaFieldDef,
  assertValidSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLInputField,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type GraphQLType,
} from "../gql"
import { inspect } from "./inspect"
import { GraphQLDate } from "../schema/date"
import { nodeTypeResolvers, resolverKinds } from "../schema/resolver-kinds"
import { getNodeTypeNames, hasCustomResolver } from "./materialize"

export interface SchemaIR {
  /** the IR's types, by index */
  types: GraphQLNamedType[]
  /** type name → index */
  index: Map<string, number>
  /** the fields of each type, by the index the engine refers to */
  fields: Array<Array<GraphQLField<any, any>>>
  /** what the engine gets */
  data: unknown
  /** the values only JS holds (`Op::JsValue`), by index */
  jsValues: unknown[]
}

const SCALARS = new Map<GraphQLNamedType, string>([
  [GraphQLString, "String"],
  [GraphQLInt, "Int"],
  [GraphQLFloat, "Float"],
  [GraphQLBoolean, "Boolean"],
  [GraphQLID, "ID"],
  [GraphQLDate, "Date"],
])

function scalarName(type: GraphQLNamedType): string | null {
  const known = SCALARS.get(type)
  if (known) return known
  // (the schema may hold its own instance of a built-in: the same name and serialize)
  for (const [scalar, name] of SCALARS)
    if (type.name === scalar.name && (type as any).serialize === (scalar as any).serialize)
      return name
  return null
}

const isPrimitive = (v: unknown) =>
  v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"

/** plain data: what the engine can hold itself (primitives, arrays and plain objects of them) */
function isPlain(v: unknown, depth = 0): boolean {
  if (isPrimitive(v)) return true
  if (depth > 100 || typeof v !== "object") return false
  if (Array.isArray(v)) return v.every((x) => isPlain(x, depth + 1))
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.values(v as object).every((x) => isPlain(x, depth + 1))
}

const INTROSPECTION_TYPES = new Set([
  "__Schema",
  "__Type",
  "__Field",
  "__InputValue",
  "__EnumValue",
  "__Directive",
])

// ---- default values as GraphQL literals (graphql-js' print(astFromValue(value, type))) -------

const integerString = /^-?(?:0|[1-9][0-9]*)$/

// (graphql-js' printString)
const escapes = Array.from({ length: 0xa0 }, (_, c) => {
  if (c === 0x08) return "\\b"
  if (c === 0x09) return "\\t"
  if (c === 0x0a) return "\\n"
  if (c === 0x0c) return "\\f"
  if (c === 0x0d) return "\\r"
  if (c === 0x22) return '\\"'
  if (c === 0x5c) return "\\\\"
  return "\\u" + c.toString(16).toUpperCase().padStart(4, "0")
})
// oxlint-disable-next-line no-control-regex
const escaped = /[\x00-\x1f\x22\x5c\x7f-\x9f]/g
const printString = (s: string) => `"${s.replace(escaped, (c) => escapes[c.charCodeAt(0)]!)}"`

/** a value as a GraphQL literal of `type` (undefined: none, like graphql-js' null AST) */
function literal(value: unknown, type: GraphQLInputType): string | undefined {
  if (isNonNullType(type)) {
    const out = literal(value, type.ofType)
    return out === "null" ? undefined : out
  }
  if (value === null) return "null"
  if (value === undefined) return undefined
  if (isListType(type)) {
    if (
      typeof value === "object" &&
      value !== null &&
      typeof (value as any)[Symbol.iterator] === "function"
    ) {
      const items: string[] = []
      for (const item of value as Iterable<unknown>) {
        const v = literal(item, type.ofType)
        if (v !== undefined) items.push(v)
      }
      return `[${items.join(", ")}]`
    }
    return literal(value, type.ofType)
  }
  if (isInputObjectType(type)) {
    if (typeof value !== "object" || value === null) return undefined
    const fields: string[] = []
    for (const field of Object.values(type.getFields())) {
      const v = literal((value as any)[field.name], field.type)
      if (v !== undefined) fields.push(`${field.name}: ${v}`)
    }
    return `{${fields.join(", ")}}`
  }
  if (isLeafType(type)) {
    const serialized = type.serialize(value)
    if (serialized == null) return undefined
    if (typeof serialized === "boolean") return String(serialized)
    if (typeof serialized === "number" && Number.isFinite(serialized)) return String(serialized)
    if (typeof serialized === "string") {
      if (isEnumType(type)) return serialized
      if (scalarName(type as GraphQLNamedType) === "ID" && integerString.test(serialized))
        return serialized
      return printString(serialized)
    }
    throw new TypeError(`Cannot convert value to AST: ${inspect(serialized)}.`)
  }
  return undefined
}

export function buildSchemaIR(schema: GraphQLSchema): SchemaIR {
  // (graphql-js' validate asserted it before every query)
  assertValidSchema(schema)
  const types = Object.values(schema.getTypeMap())
  const index = new Map<string, number>()
  types.forEach((t, i) => index.set(t.name, i))
  const jsValues: unknown[] = []
  const ref = (t: GraphQLType): unknown => {
    if (isNonNullType(t)) return ["!", ref(t.ofType)]
    if (isListType(t)) return ["[", ref(t.ofType as GraphQLType)]
    return index.get((t as GraphQLNamedType).name)
  }
  /** an argument, input field or directive argument */
  const inputValue = (a: GraphQLArgument | GraphQLInputField) => {
    const out: Record<string, unknown> = { name: a.name, type: ref(a.type) }
    if (a.description != null) out.d = a.description
    if (a.deprecationReason != null) out.dep = a.deprecationReason
    if (a.defaultValue !== undefined) {
      if (isPlain(a.defaultValue)) out.dv = a.defaultValue
      else out.dvjs = jsValues.push(a.defaultValue) - 1
      const text = literal(a.defaultValue, a.type)
      if (text !== undefined) out.dt = text
    }
    return out
  }
  /** the node type names a link resolves to (`typeMatcher` of `getNodeById({ type })`) */
  const linkTypes = (on: unknown, returnType: GraphQLOutputType): string[] => {
    const named =
      typeof on === "string" ? (schema.getType(on) ?? on) : on ? on : getNamedType(returnType)
    if (typeof named === "string") return [named]
    const t = named as GraphQLNamedType
    const names = getNodeTypeNames(t, schema)
    return names.length ? names : [t.name]
  }
  const resolver = (def: GraphQLField<any, any>): unknown => {
    const resolve = def.resolve
    if (!resolve) return null
    const kind = resolverKinds.get(resolve)
    if (!kind) return { k: "js" }
    switch (kind.k) {
      case "findOne":
      case "findMany": {
        const t = schema.getType(kind.type)
        return { k: kind.k, type: kind.type, types: t ? getNodeTypeNames(t, schema) : [] }
      }
      case "link":
        if (kind.by !== "id" || kind.from || kind.inner) return { k: "js" }
        return { k: "link", types: linkTypes(kind.on, def.type) }
      case "date":
        if (kind.from || kind.fromNode || kind.inner) return { k: "js" }
        return { k: "date" }
      case "child":
      case "childrenOf":
        return { k: kind.k, types: [kind.type] }
      case "parent":
      case "children":
      case "distinct":
      case "max":
      case "min":
      case "sum":
      case "group":
        return { k: kind.k }
      default:
        return { k: "js" }
    }
  }
  const query = schema.getQueryType()
  const fields: Array<Array<GraphQLField<any, any>>> = []
  const data = types.map((t, i) => {
    const out: Record<string, unknown> = { name: t.name }
    if (t.description != null) out.d = t.description
    let defs: Array<GraphQLField<any, any>> = []
    if (isObjectType(t) || isInterfaceType(t)) {
      out.kind = isObjectType(t) ? "O" : "I"
      const intro = INTROSPECTION_TYPES.has(t.name)
      defs = Object.values(t.getFields())
      // (introspection's root fields: graphql-js resolves them on the query type only)
      if (t === query) defs = [...defs, SchemaMetaFieldDef, TypeMetaFieldDef]
      out.fields = defs.map((def) => {
        const meta = t === query && (def === SchemaMetaFieldDef || def === TypeMetaFieldDef)
        const f: Record<string, unknown> = {
          name: def.name,
          type: ref(def.type),
          r: intro || meta ? { k: "intro" } : resolver(def),
          custom: hasCustomResolver(def),
          args: def.args.map(inputValue),
        }
        if (def.description != null) f.d = def.description
        if (def.deprecationReason != null) f.dep = def.deprecationReason
        if (meta) f.meta = true
        return f
      })
      out.ifaces = t.getInterfaces().map((x) => index.get(x.name))
      if (isObjectType(t)) out.isTypeOf = typeof t.isTypeOf === "function"
    } else if (isUnionType(t)) out.kind = "U"
    else if (isScalarType(t)) {
      out.kind = "S"
      out.scalar = scalarName(t)
      if (t.specifiedByURL != null) out.sbu = t.specifiedByURL
    } else if (isEnumType(t)) {
      out.kind = "E"
      // (serialize looks values up in a Map: the last of equal values wins)
      const lookup = new Map<unknown, string>()
      for (const v of t.getValues()) lookup.set(v.value, v.name)
      if ([...lookup.keys()].every(isPrimitive)) out.enum = [...lookup.entries()]
      out.values = t.getValues().map((v) => {
        const o: Record<string, unknown> = { name: v.name }
        if (isPlain(v.value)) o.v = v.value
        else o.vjs = jsValues.push(v.value) - 1
        if (v.description != null) o.d = v.description
        if (v.deprecationReason != null) o.dep = v.deprecationReason
        return o
      })
    } else {
      out.kind = "N"
      out.inputFields = Object.values(
        (t as any).getFields() as Record<string, GraphQLInputField>,
      ).map(inputValue)
      if ((t as any).isOneOf) out.oneOf = true
    }
    if (isInterfaceType(t) || isUnionType(t)) {
      out.possible = schema.getPossibleTypes(t).map((p) => index.get(p.name))
      out.resolveType =
        typeof t.resolveType === "function" && nodeTypeResolvers.has(t.resolveType) ? "node" : "js"
    }
    if (isInterfaceType(t))
      out.subIfaces = schema.getImplementations(t).interfaces.map((x) => index.get(x.name))
    fields[i] = defs
    return out
  })
  const ir: Record<string, unknown> = {
    query: index.get(query!.name),
    types: data,
    directives: schema.getDirectives().map((d) => {
      const o: Record<string, unknown> = {
        name: d.name,
        locs: [...d.locations],
        args: d.args.map(inputValue),
        rep: d.isRepeatable,
      }
      if (d.description != null) o.d = d.description
      if ((d as any).deprecationReason != null) o.dep = (d as any).deprecationReason
      return o
    }),
  }
  const mutation = schema.getMutationType()
  const subscription = schema.getSubscriptionType()
  if (mutation) ir.mutation = index.get(mutation.name)
  if (subscription) ir.subscription = index.get(subscription.name)
  if (schema.description != null) ir.d = schema.description
  return { types, index, fields, data: ir, jsValues }
}
