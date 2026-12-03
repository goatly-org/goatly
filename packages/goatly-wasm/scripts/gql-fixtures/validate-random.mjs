// Random documents over a schema for the validation fixtures (validate.mjs): selections with
// typos, aliases that collide, arguments of right and wrong types, variables declared or not,
// fragments (cycles, wrong types, unknown ones), directives in right and wrong places. Each
// document has a noise level: how likely the walk is to stray from what the schema allows.
import { createRequire } from "node:module"
const require = createRequire(new URL("../../../goatly/package.json", import.meta.url))
const g = require("graphql")

export function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function randomDocument(schema, random) {
  const r = random
  const chance = (p) => r() < p
  // how wrong the document gets (0: only what a random walk over a valid schema produces)
  const noise = [0, 0, 0.15, 0.4, 1][Math.floor(r() * 5)]
  const bad = (p) => r() < p * noise
  const pick = (a) => a[Math.floor(r() * a.length)]
  const types = Object.values(schema.getTypeMap())
  const composite = types.filter(g.isCompositeType)
  const typeNames = types.map((t) => t.name)
  const directives = schema.getDirectives()
  const ALIASES = ["a", "b", "x", "name", "id"]
  const fragNames = ["F", "G", "H", "Frag"]
  const vars = []
  const typo = (name) => {
    if (name.length < 2) return name + "x"
    const i = Math.floor(r() * name.length)
    switch (Math.floor(r() * 3)) {
      case 0:
        return name.slice(0, i) + name.slice(i + 1)
      case 1:
        return name.slice(0, i) + name[i].toUpperCase() + name.slice(i + 1)
      default:
        return name.slice(0, i) + "e" + name.slice(i)
    }
  }
  const mutateType = (t) => {
    const s = String(t)
    switch (Math.floor(r() * 6)) {
      case 0:
        return s.endsWith("!") ? s.slice(0, -1) : s + "!"
      case 1:
        return `[${s}]`
      case 2:
        return pick(typeNames)
      case 3:
        return typo(g.getNamedType(t).name)
      default:
        return s
    }
  }
  const overlaps = (a, b) =>
    a === b ||
    (g.isAbstractType(a) && schema.isSubType(a, b)) ||
    (g.isAbstractType(b) && schema.isSubType(b, a)) ||
    (g.isAbstractType(a) &&
      g.isAbstractType(b) &&
      schema.getPossibleTypes(a).some((t) => schema.isSubType(b, t)))
  const variable = (t) => {
    if (chance(0.3) && vars.length) return "$" + pick(vars).name
    const name = "v" + vars.length
    if (!bad(0.15))
      vars.push({
        name,
        type: bad(0.3) ? mutateType(t) : String(t),
        default: chance(0.2) ? value(g.getNullableType(t), 2, true) : undefined,
      })
    return "$" + name
  }
  const randomLiteral = () =>
    pick([
      '"s"',
      "1",
      "1.5",
      "true",
      "null",
      "RED",
      "SIT",
      "[1]",
      "{a: 1}",
      '"""b"""',
      "[]",
      "{}",
      "-3",
      "BROWN",
      "[null]",
    ])
  function value(t, depth, constant = false) {
    if (depth > 4) return "null"
    if (!constant && chance(0.08)) return variable(t)
    if (bad(0.1)) return randomLiteral()
    if (g.isNonNullType(t)) return bad(0.05) ? "null" : value(t.ofType, depth, constant)
    if (chance(0.05)) return "null"
    if (g.isListType(t)) {
      if (chance(0.3)) return value(t.ofType, depth + 1, constant)
      const n = Math.floor(r() * 3)
      return `[${Array.from({ length: n }, () => value(t.ofType, depth + 1, constant)).join(", ")}]`
    }
    if (g.isEnumType(t)) {
      const vals = t.getValues().map((v) => v.name)
      return bad(0.15) ? typo(pick(vals)) : pick(vals)
    }
    if (g.isInputObjectType(t)) {
      const fields = Object.values(t.getFields())
      let parts = []
      for (const f of fields) {
        if (g.isRequiredInputField(f) ? !bad(0.15) : chance(0.35))
          parts.push(`${f.name}: ${value(f.type, depth + 1, constant)}`)
      }
      if (t.isOneOf && !bad(0.5)) {
        const f = pick(fields)
        parts = [
          parts.length
            ? parts[0]
            : `${f.name}: ${value(g.getNullableType(f.type), depth + 1, constant)}`,
        ]
      }
      if (bad(0.1)) parts.push(`${typo(pick(fields).name)}: 1`)
      if (bad(0.05) && parts.length) parts.push(pick(parts))
      return `{${parts.join(", ")}}`
    }
    switch (t.name) {
      case "Int":
        return bad(0.2) ? "2147483648" : pick(["1", "0", "-7", "3"])
      case "Float":
        return pick(["1.5", "2", "-0.5e3"])
      case "String":
        return pick(['"str"', '""', '"""block"""'])
      case "Boolean":
        return pick(["true", "false"])
      case "ID":
        return pick(['"id"', "4"])
      default:
        return pick(['"x"', "1", constant ? "{a: [1]}" : "{a: [1, $v0]}", "ENUMISH", "[true]"])
    }
  }
  function args(defs) {
    const parts = []
    for (const a of defs) {
      if (g.isRequiredArgument(a) ? !bad(0.1) : chance(0.4))
        parts.push(`${a.name}: ${value(a.type, 0)}`)
    }
    if (bad(0.08))
      parts.push(
        `${defs.length && chance(0.7) ? typo(pick(defs).name) : "unknown"}: ${randomLiteral()}`,
      )
    if (bad(0.05) && parts.length) parts.push(pick(parts))
    return parts.length ? `(${parts.join(", ")})` : ""
  }
  function dirs(location) {
    let out = ""
    while (chance(0.12)) {
      const fitting = directives.filter((d) => d.locations.includes(location))
      const d = bad(0.1)
        ? { name: typo(pick(directives).name), args: [] }
        : bad(0.3) || !fitting.length
          ? pick(directives)
          : pick(fitting)
      out += ` @${d.name}${args(d.args)}`
    }
    return out
  }
  const frags = []
  const nFrags = Math.floor(r() * 4)
  for (let i = 0; i < nFrags; i++) {
    const t = bad(0.1) ? schema.getType(pick(typeNames)) : pick(composite)
    frags.push({ index: i, name: bad(0.1) ? pick(fragNames) : fragNames[i], type: t })
  }
  // (the fragment whose body is being written: spreads go to later ones, unless they stray)
  let current = -1
  function selections(type, depth) {
    const n = 1 + Math.floor(r() * (depth > 3 ? 2 : 4))
    const out = []
    for (let i = 0; i < n; i++) {
      const k = r()
      if (k < 0.72 || !type) out.push(field(type, depth))
      else if (k < 0.86) {
        const fitting = composite.filter((t) => overlaps(t, type))
        const cond = chance(0.15)
          ? ""
          : ` on ${bad(0.1) ? pick(typeNames) : bad(0.3) || !fitting.length ? pick(composite).name : pick(fitting).name}`
        const t = cond ? schema.getType(cond.slice(4)) : type
        out.push(
          `...${cond}${dirs("INLINE_FRAGMENT")} { ${selections(g.isCompositeType(t) ? t : type, depth + 1)} }`,
        )
      } else {
        const fitting = frags.filter(
          (f) => f.index > current && g.isCompositeType(f.type) && overlaps(f.type, type),
        )
        if (!fitting.length && !bad(0.5)) {
          out.push(field(type, depth))
          continue
        }
        const name =
          bad(0.1) || !frags.length
            ? "Nope"
            : bad(0.3) || !fitting.length
              ? pick(frags).name
              : pick(fitting).name
        out.push(`...${name}${dirs("FRAGMENT_SPREAD")}`)
      }
    }
    return out.join(" ")
  }
  function field(type, depth) {
    const fields =
      type && (g.isObjectType(type) || g.isInterfaceType(type))
        ? Object.values(type.getFields())
        : []
    let name
    let def
    if (!fields.length || chance(0.08))
      name = !fields.length || !bad(0.5) ? "__typename" : pick(["unknown", "name", "id"])
    else if (type === schema.getQueryType() && chance(0.04)) {
      def = chance(0.5) ? g.SchemaMetaFieldDef : g.TypeMetaFieldDef
      name = def.name
    } else {
      def = pick(fields)
      name = def.name
      if (bad(0.06)) {
        name = typo(name)
        def = fields.find((f) => f.name === name)
      }
    }
    const alias = chance(0.25) ? pick(ALIASES) + ": " : ""
    let s = alias + name + (def ? args(def.args) : bad(0.1) ? "(a: 1)" : "") + dirs("FIELD")
    const named = def && g.getNamedType(def.type)
    const wantsSub = named ? g.isCompositeType(named) : name !== "__typename" && chance(0.3)
    if (depth < 6 && (wantsSub ? !bad(0.07) : bad(0.04)))
      s += ` { ${selections(named && g.isCompositeType(named) ? named : undefined, depth + 1)} }`
    return s
  }
  const defs = []
  const nOps = chance(0.85) ? 1 : 2
  for (let i = 0; i < nOps; i++) {
    vars.length = 0
    current = -1
    const kind = pick(["query", "query", "query", "mutation", "subscription"])
    const root =
      kind === "query"
        ? schema.getQueryType()
        : kind === "mutation"
          ? schema.getMutationType()
          : schema.getSubscriptionType()
    const body = selections(root ?? schema.getQueryType(), 0)
    const name = nOps > 1 || chance(0.5) ? ` Op${bad(0.1) ? 0 : i}` : ""
    if (bad(0.15))
      vars.push({ name: "unused" + i, type: pick(["Int", "String!", "[ID]", "Dog", "Nope"]) })
    const varDefs = vars.length
      ? `(${vars.map((v) => `$${v.name}: ${v.type}${v.default !== undefined ? ` = ${v.default}` : ""}${dirs("VARIABLE_DEFINITION")}`).join(", ")})`
      : ""
    defs.push(
      !name && !varDefs && kind === "query" && chance(0.5)
        ? `{ ${body} }`
        : `${kind}${name}${varDefs}${dirs(kind.toUpperCase())} { ${body} }`,
    )
  }
  for (const f of frags) {
    current = f.index
    vars.length = 0
    defs.push(
      `fragment ${f.name} on ${f.type.name}${dirs("FRAGMENT_DEFINITION")} { ${selections(g.isCompositeType(f.type) ? f.type : undefined, 1)} }`,
    )
  }
  return defs.join("\n")
}
