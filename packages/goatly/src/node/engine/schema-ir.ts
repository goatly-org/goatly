/**
 * The schema as the engine sees it (crate/src/schema.rs in @goatly/wasm): every named type by
 * index, the fields of object and interface types with their return types and resolvers. A
 * field whose resolver is one of goatly's own (`resolverKinds`) runs in the engine; any other
 * resolver is called in JS (`k: "js"`).
 */
import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  GraphQLString,
  SchemaMetaFieldDef,
  TypeMetaFieldDef,
  getNamedType,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from "../gql"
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

export function buildSchemaIR(schema: GraphQLSchema): SchemaIR {
  const types = Object.values(schema.getTypeMap())
  const index = new Map<string, number>()
  types.forEach((t, i) => index.set(t.name, i))
  const ref = (t: GraphQLOutputType): unknown => {
    if (isNonNullType(t)) return ["!", ref(t.ofType)]
    if (isListType(t)) return ["[", ref(t.ofType)]
    return index.get((t as GraphQLNamedType).name)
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
    let defs: Array<GraphQLField<any, any>> = []
    if (isObjectType(t) || isInterfaceType(t)) {
      out.kind = isObjectType(t) ? "O" : "I"
      defs = Object.values(t.getFields())
      // (introspection's root fields: graphql-js resolves them on the query type only)
      if (t === query) defs = [...defs, SchemaMetaFieldDef, TypeMetaFieldDef]
      out.fields = defs.map((def) => ({
        name: def.name,
        type: ref(def.type),
        r: resolver(def),
        custom: hasCustomResolver(def),
      }))
      if (isObjectType(t)) out.isTypeOf = typeof t.isTypeOf === "function"
    } else if (isUnionType(t)) out.kind = "U"
    else if (isScalarType(t)) {
      out.kind = "S"
      out.scalar = scalarName(t)
    } else if (isEnumType(t)) {
      out.kind = "E"
      // (serialize looks values up in a Map: the last of equal values wins)
      const lookup = new Map<unknown, string>()
      for (const v of t.getValues()) lookup.set(v.value, v.name)
      if ([...lookup.keys()].every(isPrimitive)) out.enum = [...lookup.entries()]
    } else out.kind = "N"
    if (isInterfaceType(t) || isUnionType(t)) {
      out.possible = schema.getPossibleTypes(t).map((p) => index.get(p.name))
      out.resolveType =
        typeof t.resolveType === "function" && nodeTypeResolvers.has(t.resolveType) ? "node" : "js"
    }
    fields[i] = defs
    return out
  })
  return {
    types,
    index,
    fields,
    data: { query: index.get(query!.name), types: data },
  }
}
