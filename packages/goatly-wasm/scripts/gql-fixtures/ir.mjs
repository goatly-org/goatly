// The engine's schema IR of a graphql-js schema, for the front end's Rust tests (crate/src/gql):
// the same format goatly's `engine/schema-ir.ts` sends, without goatly's resolver kinds (every
// field with a resolver is "js", the introspection fields "intro").
//
//   import { irOf } from "./ir.mjs"; JSON.stringify(irOf(buildSchema(sdl)))
//
// Default values and enum internal values that aren't plain data are left out (`dvjs` / `vjs` are
// for those in goatly).
import { createRequire } from "node:module"
const require = createRequire(new URL("../../../goatly/package.json", import.meta.url))
const g = require("graphql")

const isPlain = (v, depth = 0) => {
  if (v === null || ["string", "number", "boolean"].includes(typeof v)) return true
  if (depth > 100 || typeof v !== "object") return false
  if (Array.isArray(v)) return v.every((x) => isPlain(x, depth + 1))
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.values(v).every((x) => isPlain(x, depth + 1))
}

export function irOf(schema) {
  g.assertValidSchema(schema)
  const types = Object.values(schema.getTypeMap())
  const index = new Map(types.map((t, i) => [t.name, i]))
  const ref = (t) => {
    if (g.isNonNullType(t)) return ["!", ref(t.ofType)]
    if (g.isListType(t)) return ["[", ref(t.ofType)]
    return index.get(t.name)
  }
  const inputValue = (a) => {
    const out = { name: a.name, type: ref(a.type) }
    if (a.description != null) out.d = a.description
    if (a.deprecationReason != null) out.dep = a.deprecationReason
    if (a.defaultValue !== undefined) {
      if (isPlain(a.defaultValue)) out.dv = a.defaultValue
      const ast = g.astFromValue(a.defaultValue, a.type)
      if (ast) out.dt = g.print(ast)
    }
    return out
  }
  const SCALARS = ["String", "Int", "Float", "Boolean", "ID"]
  const query = schema.getQueryType()
  const introspectionResolvers = new Set()
  for (const t of g.introspectionTypes)
    if (g.isObjectType(t))
      for (const f of Object.values(t.getFields())) introspectionResolvers.add(f.resolve)
  introspectionResolvers.add(g.SchemaMetaFieldDef.resolve)
  introspectionResolvers.add(g.TypeMetaFieldDef.resolve)
  const data = types.map((t) => {
    const out = { name: t.name }
    if (t.description != null) out.d = t.description
    if (g.isObjectType(t) || g.isInterfaceType(t)) {
      out.kind = g.isObjectType(t) ? "O" : "I"
      let defs = Object.values(t.getFields())
      if (t === query) defs = [...defs, g.SchemaMetaFieldDef, g.TypeMetaFieldDef]
      out.fields = defs.map((def) => {
        const f = {
          name: def.name,
          type: ref(def.type),
          r: def.resolve ? { k: introspectionResolvers.has(def.resolve) ? "intro" : "js" } : null,
          args: def.args.map(inputValue),
        }
        if (def.description != null) f.d = def.description
        if (def.deprecationReason != null) f.dep = def.deprecationReason
        if (def === g.SchemaMetaFieldDef || def === g.TypeMetaFieldDef) f.meta = true
        return f
      })
      out.ifaces = t.getInterfaces().map((i) => index.get(i.name))
      if (g.isObjectType(t)) out.isTypeOf = typeof t.isTypeOf === "function"
    } else if (g.isUnionType(t)) out.kind = "U"
    else if (g.isScalarType(t)) {
      out.kind = "S"
      out.scalar = SCALARS.includes(t.name) ? t.name : null
      if (t.specifiedByURL != null) out.sbu = t.specifiedByURL
    } else if (g.isEnumType(t)) {
      out.kind = "E"
      const lookup = new Map()
      for (const v of t.getValues()) lookup.set(v.value, v.name)
      out.enum = [...lookup.entries()]
      out.values = t.getValues().map((v) => {
        const o = { name: v.name, v: v.value }
        if (v.description != null) o.d = v.description
        if (v.deprecationReason != null) o.dep = v.deprecationReason
        return o
      })
    } else {
      out.kind = "N"
      out.inputFields = Object.values(t.getFields()).map(inputValue)
      if (t.isOneOf) out.oneOf = true
    }
    if (g.isInterfaceType(t) || g.isUnionType(t)) {
      out.possible = schema.getPossibleTypes(t).map((p) => index.get(p.name))
      out.resolveType = "js"
    }
    if (g.isInterfaceType(t))
      out.subIfaces = schema.getImplementations(t).interfaces.map((i) => index.get(i.name))
    return out
  })
  const out = {
    query: index.get(query.name),
    types: data,
    directives: schema.getDirectives().map((d) => {
      const o = {
        name: d.name,
        locs: [...d.locations],
        args: d.args.map(inputValue),
        rep: d.isRepeatable,
      }
      if (d.description != null) o.d = d.description
      if (d.deprecationReason != null) o.dep = d.deprecationReason
      return o
    }),
  }
  const m = schema.getMutationType()
  const s = schema.getSubscriptionType()
  if (m) out.mutation = index.get(m.name)
  if (s) out.subscription = index.get(s.name)
  if (schema.description != null) out.d = schema.description
  return out
}
