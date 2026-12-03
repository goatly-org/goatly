// Fixtures for the front end's values, scalars, inspect, introspection and printSchema tests
// (crate/src/gql/{values,scalars,inspect,introspect,print_schema}.rs): graphql-js 16's answers
// for many inputs, written to crate/src/gql/fixtures/values/*.json.
//
//   node scripts/gql-fixtures/values.mjs
//
// Values that JSON can't hold are tagged objects (`enc`): {"$":"undef"}, {"$":"num","v":"NaN"}
// (NaN, Infinity, -Infinity, -0), {"$":"bigint","v":"12"}, {"$":"date","v":<time or null>},
// {"$":"js","v":<index>} (a value only JS has: `jsValues[index]`, its inspect string in the
// file's `jsInspect`). AST nodes are graphql-js' JSON (locations as {start, end}); error nodes
// are [start, end, kind].
import { createRequire } from "node:module"
import { mkdirSync, writeFileSync } from "node:fs"
import { irOf } from "./ir.mjs"
const require = createRequire(new URL("../../../goatly/package.json", import.meta.url))
const g = require("graphql")
const { inspect } = require("graphql/jsutils/inspect.js")

const out = new URL("../../crate/src/gql/fixtures/values/", import.meta.url)
mkdirSync(out, { recursive: true })
const write = (name, data, compact) =>
  writeFileSync(new URL(name, out), JSON.stringify(data, null, compact ? undefined : 1) + "\n")

// ---- values only JS has ------------------------------------------------------------------------
// (a class instance: inspect shows its constructor's name)
// oxlint-disable-next-line no-extraneous-class
class Box {
  constructor(v) {
    this.v = v
  }
}
const jsValues = [new Map([["k", 1]]), new Box(1), new Box({ deep: { deeper: [1] } })]
const jsInspect = jsValues.map((v) => inspect(v))

function enc(v) {
  if (v === undefined) return { $: "undef" }
  if (typeof v === "number") {
    if (Object.is(v, -0)) return { $: "num", v: "-0" }
    if (!Number.isFinite(v)) return { $: "num", v: String(v) }
    return v
  }
  if (typeof v === "bigint") return { $: "bigint", v: String(v) }
  if (v instanceof Date) return { $: "date", v: Number.isNaN(v.getTime()) ? null : v.getTime() }
  const js = jsValues.indexOf(v)
  if (js >= 0) return { $: "js", v: js }
  if (Array.isArray(v)) return v.map(enc)
  if (v !== null && typeof v === "object") {
    const o = {}
    for (const k of Object.keys(v)) o[k] = enc(v[k])
    return o
  }
  return v
}
const errOf = (e) => ({
  message: e.message,
  nodes: (e.nodes ?? []).map((n) => [n.loc.start, n.loc.end, n.kind]),
})
const ast = (n) => JSON.parse(JSON.stringify(n))

// ---- the schema of the values tests --------------------------------------------------------------
const SDL = `
scalar JSON
scalar Odd
scalar Strict
scalar Undef
enum Color { RED GREEN BLUE @deprecated }
enum Big { ALPHA BETA GAMMA DELTA EPSILON ZETA }
input Point { x: Int! y: Int = 0 label: String }
input Nested { p: Point! ps: [Point!] tags: [[String!]] = [["a"]] color: Color = GREEN n: Nested }
input Defaults {
  a: Int = 1
  b: [Int] = [1, 2]
  c: Point = {x: 3}
  d: Color = BLUE
  e: String = "s"
  f: JSON = 5
  g: Color = RED
  h: JSON
  i: [Color] = [RED, GREEN]
}
input One @oneOf { a: Int b: String c: Point }
directive @dir(a: Int = 5, b: [String!]!, c: Point) on FIELD
type Query {
  a(i: Int, ni: Int!, dflt: Int = 42): String
  all(i: Int, s: String, b: Boolean, fl: Float, id: ID, c: Color, big: Big, l: [Int], ll: [[Int!]], nl: [Int!],
      p: Point, n: Nested, d: Defaults, o: One, j: JSON, odd: Odd, dc: Color = RED, dp: Point = {x: 9}): String
}
`
const schema = g.buildSchema(SDL)
const Color = schema.getType("Color")
Color.getValue("RED").value = 0
Color.getValue("GREEN").value = 1
Color.getValue("BLUE").value = "blue"
schema.getType("Big").getValue("ALPHA").value = jsValues[0]
// (the defaults built from the SDL hold the enum names: recompute them with the internal values)
for (const t of [schema.getType("Nested"), schema.getType("Defaults")])
  for (const f of Object.values(t.getFields()))
    if (f.astNode.defaultValue) f.defaultValue = g.valueFromAST(f.astNode.defaultValue, f.type)
for (const a of schema.getQueryType().getFields().all.args)
  if (a.astNode.defaultValue) a.defaultValue = g.valueFromAST(a.astNode.defaultValue, a.type)

const Odd = schema.getType("Odd")
Odd.parseValue = (v) => {
  if (typeof v === "number" && Math.abs(v) % 2 === 1) return v
  throw new TypeError(`Odd cannot represent: ${String(v)}`)
}
const Strict = schema.getType("Strict")
Strict.parseValue = (v) => {
  if (v === "ok") return "OK"
  throw new g.GraphQLError(`Strict says no: ${typeof v}`)
}
const Undef = schema.getType("Undef")
Undef.parseValue = (v) => (v === "x" ? "X" : undefined)

const ir = irOf(schema)
// (after irOf: astFromValue cannot print it)
schema.getType("Defaults").getFields().h.defaultValue = jsValues[1]
{
  // values only JS has: ALPHA's internal value, Defaults.h's default
  const big = ir.types.find((t) => t.name === "Big")
  delete big.values[0].v
  big.values[0].vjs = 0
  big.enum = big.enum.filter(([, n]) => n !== "ALPHA")
  const defaults = ir.types.find((t) => t.name === "Defaults")
  const h = defaults.inputFields.find((f) => f.name === "h")
  h.dvjs = 1
}

// ---- getVariableValues -------------------------------------------------------------------------
const nums = Array.from({ length: 12 }, (_, i) => i + 1)
const V = (vars, inputs, maxErrors) => ({ vars, inputs, maxErrors })
const variableCases = [
  ...[
    1,
    1.5,
    "1",
    2147483647,
    2147483648,
    -2147483648,
    -2147483649,
    NaN,
    Infinity,
    -Infinity,
    -0,
    null,
    true,
    [1],
    { a: 1 },
    10n,
    new Date(0),
    new Date(NaN),
    nums,
    { a: { b: { c: {} } } },
    { a: { b: { c: { d: 1 } } } },
    [[[1]]],
    [[[]]],
    jsValues[2],
    jsValues[0],
    'quote"\n é😀',
  ].map((i) => V("$i: Int", { i })),
  V("$i: Int", {}),
  V("$i: Int", { i: undefined }),
  V("$i: Int", { other: 1 }),
  V("$ni: Int!", {}),
  V("$ni: Int!", { ni: null }),
  V("$ni: Int!", { ni: undefined }),
  V("$ni: Int!", { ni: 3 }),
  ...[1, "x", ["a"], true, 1.5].map((s) => V("$s: String", { s })),
  ...[1.5, "1.5", NaN, Infinity, 1, -0, 1e300].map((fl) => V("$fl: Float", { fl })),
  ...[1, true, "true", 0].map((b) => V("$b: Boolean", { b })),
  ...["1", 1, 1.5, 1e21, true, -0, 2 ** 53 + 2, 123n, -12].map((id) => V("$id: ID", { id })),
  ...["RED", "red", "BLU", 1, "BLUE", {}, "GREEN", null, ["RED"], "ZZZZZZZ"].map((c) =>
    V("$c: Color", { c }),
  ),
  ...["ALPHA", "ALHPA", 2, "beta", "DELTA"].map((big) => V("$big: Big", { big })),
  ...[[1, 2], 1, [1, "a", null], null, [[1]], [], "x"].map((l) => V("$l: [Int]", { l })),
  ...[[[1], [2, null]], 1, [1, [2]], [[null]], [["a", 1.5]]].map((ll) =>
    V("$ll: [[Int!]]", { ll }),
  ),
  ...[[], [null], null, [1, null, 2]].map((nl) => V("$nl: [Int!]!", { nl })),
  V("$nl: [Int!]!", {}),
  ...[
    { x: 1 },
    { y: 1 },
    { x: 1, z: 2 },
    { x: 1, lable: "a" },
    "str",
    [{ x: 1 }],
    { x: null },
    { x: "1", y: "2" },
    { x: 1, y: undefined },
    { x: 1, y: null },
    new Date(0),
    { x: 1, X: 2, xx: 3 },
    {},
    jsValues[1],
  ].map((p) => V("$p: Point", { p })),
  V("$n: Nested", {
    n: {
      p: { x: 1 },
      ps: [{ x: 1 }, { y: 2 }, { x: "a" }],
      tags: [["a", null], "b"],
      n: { p: {} },
    },
  }),
  V("$n: Nested", { n: { p: { x: 1 }, ps: { x: 5 }, tags: "t", color: "BLUE" } }),
  V("$n: Nested", { n: { p: { x: 1 }, tags: null, color: null, n: null } }),
  V("$d: Defaults", { d: {} }),
  V("$d: Defaults", { d: { a: null, b: 3, c: { x: 1 }, d: "GREEN", h: 5 } }),
  ...[
    { a: 1 },
    {},
    { a: 1, b: "x" },
    { a: null },
    { a: null, b: null },
    { c: { x: 1 } },
    { d: 1 },
    { a: "x" },
    { a: undefined },
    { c: {} },
  ].map((o) => V("$o: One", { o })),
  V("$o: [One!]", { o: [{ a: 1 }, { b: null }] }),
  V("$j: JSON", { j: { k: [1, { x: null }] } }),
  V("$j: JSON", { j: null }),
  ...[3, 2, "a", -3, undefined].map((odd) => V("$odd: Odd", { odd })),
  ...["ok", "no", 1].map((st) => V("$st: Strict", { st })),
  ...[1, "x"].map((u) => V("$u: Undef", { u })),
  V("$q: Query", { q: 1 }),
  V("$q: [Query!]", {}),
  V("$x: Nope", { x: 1 }),
  V("$x: [[Nope]!]", {}),
  V(
    '$i: Int = 5, $c: Color = GREEN, $p: Point = {x: 1}, $bad: Int = "x", $l: [Color] = RED, $n: Int = null, $o: One = {a: 1}',
    {},
  ),
  V("$i: Int = 5", { i: null }),
  V("$i: Int! = 5", {}),
  V("$a: Int!, $b: Int!, $c: Int!, $d: Int!", {}, 2),
  V("$a: Int!, $b: Int!, $c: Int!, $d: Int!", {}, 4),
  V("$a: Int!, $b: Int!, $c: Int!, $d: Int!", {}, 3),
  V("$a: Int!, $b: Int!", {}, 0),
  V("$l: [Int]", { l: ["a", "b", "c"] }, 2),
  V("$l: [Int], $i: Int!", { l: ["a", "b"] }, 2),
  V("$i: Int, $s: String!, $c: Color, $p: Point!", {
    i: 1,
    s: "s",
    c: "BLUE",
    p: { x: 1, y: 2, label: null },
  }),
  V("$i: Int, $s: String!, $c: Color, $p: Point!", { i: "1", s: 2, c: "PINK", p: { y: 2 } }),
]
const variables = variableCases.map(({ vars, inputs, maxErrors }) => {
  const doc = g.parse(`query Q(${vars}) { a(ni: 1) }`)
  const defs = doc.definitions[0].variableDefinitions
  const r = g.getVariableValues(schema, defs, inputs, { maxErrors: maxErrors ?? 50 })
  return {
    vars,
    defs: ast(defs),
    inputs: enc(inputs),
    maxErrors: maxErrors ?? 50,
    ...(r.errors ? { errors: r.errors.map(errOf) } : { coerced: enc(r.coerced) }),
  }
})

// ---- getArgumentValues / getDirectiveValues ----------------------------------------------------
// lit: a custom scalar literal (calls ParseLiteral with the emitted node: `emit.rs`)
const A = (query, variables = {}, lit) => ({ query, variables, lit })
const argumentCases = [
  A("{ a(ni: 1) }"),
  A("{ a }"),
  A("{ a(ni: null) }"),
  A("query($v: Int) { a(ni: $v) }"),
  A("query($v: Int) { a(ni: $v) }", { v: null }),
  A("query($v: Int) { a(ni: $v) }", { v: 7 }),
  A("query($v: Int, $w: Int) { a(ni: $v, dflt: $w) }", { v: 1 }),
  A("query($v: Int, $w: Int) { a(ni: $v, dflt: $w) }", { v: 1, w: null }),
  A("query($v: Int, $w: Int) { a(ni: $v, dflt: $w) }", { v: 1, w: undefined }),
  A('{ a(ni: "x") }'),
  A("{ a(ni: 1.5) }"),
  A("{ a(ni: 2147483648) }"),
  A("{ a(ni: 1, ni: 2) }"),
  A("{ a(ni: 1, i: null, dflt: null) }"),
  A("query($v: Int) { a(ni: 1, i: $v) }", { v: undefined }),
  A(
    '{ all(i: -0, s: "s", b: true, fl: 1, id: 12, c: RED, big: ALPHA, l: 1, ll: [[1]], nl: [1, 2], dc: BLUE) }',
  ),
  A('{ all(id: "x", fl: 1e400, l: [1, null], c: GREEN, big: BETA) }'),
  A("query($x: Int) { all(ll: [[1, $x]]) }"),
  A("query($x: Int) { all(l: [1, $x]) }"),
  A("query($x: Int) { all(nl: [1, $x]) }", { x: 2 }),
  A("query($x: Int, $y: Int) { all(p: {x: $x, y: $y}) }", { x: 1 }),
  A("query($x: Int, $y: Int) { all(p: {x: $x, y: $y}) }", {}),
  A("query($a: Int) { all(o: {a: $a}) }", {}),
  A("query($a: Int) { all(o: {a: $a}) }", { a: 3 }),
  A('{ all(o: {a: 1, b: "x"}) }'),
  A("{ all(o: {a: null}) }"),
  A("{ all(o: {c: {x: 1}}) }"),
  A("{ all(n: {p: {x: 1}, ps: {x: 2}}) }"),
  A('{ all(n: {p: {x: 1}, ps: [{x: 2}, {x: 3, y: 4}], tags: ["a", ["b"]], color: BLUE}) }'),
  A("{ all(p: {x: 1, z: 1}) }"),
  A("{ all(d: {}) }"),
  A("{ all(d: {a: 3, b: null, i: BLUE}) }"),
  A("{ all(c: RED, c: 1) }"),
  A('{ all(c: "RED") }'),
  A("{ all(c: PINK) }"),
  A("query($p: Point) { all(p: $p) }", { p: { x: 1, y: 2 } }),
  A("query($c: Color) { all(c: $c) }", { c: 1 }),
  A('{ all(j: {k: [1, null, "x"]}) }', {}, true),
  A("{ all(odd: 3) }", {}, true),
  A("query($j: JSON) { all(j: $j) }", { j: { a: 1 } }),
  A("{ all }"),
  A('{ a(ni: 1) @dir(b: "x") }'),
  A('{ a(ni: 1) @dir(b: ["x", "y"], c: {x: 1}, a: null) }'),
  A("{ a(ni: 1) @dir }"),
  A('{ a(ni: 1) @dir(b: "x") @dir(b: "y") }'),
  A("query($v: Boolean!) { a(ni: 1) @skip(if: $v) @include(if: true) }", { v: true }),
  A("query($v: Boolean!) { a(ni: 1) @skip(if: $v) }"),
  A("{ a(ni: 1) }"),
]
const argumentsOut = argumentCases.map(({ query, variables: vars, lit }) => {
  const doc = g.parse(query)
  const field = doc.definitions[0].selectionSet.selections[0]
  const def = schema.getQueryType().getFields()[field.name.value]
  const run = (f) => {
    try {
      const v = f()
      return v === undefined ? { none: true } : { value: enc(v) }
    } catch (e) {
      return { error: errOf(e) }
    }
  }
  return {
    query,
    field: ast(field),
    variables: enc(vars),
    ...(lit ? { lit: true } : {}),
    args: run(() => g.getArgumentValues(def, field, vars)),
    directives: ["dir", "skip", "include", "deprecated"].map((name) => ({
      name,
      result: run(() => g.getDirectiveValues(schema.getDirective(name), field, vars)),
    })),
  }
})

// ---- valueFromAST ------------------------------------------------------------------------------
const F = (value, type, variables, lit) => ({ value, type, variables, lit })
const fromAstCases = [
  F("1", "Int"),
  F("1.5", "Int"),
  F("1", "Float"),
  F('"s"', "ID"),
  F("1", "ID"),
  F("1.0", "ID"),
  F("RED", "Color"),
  F("BLUE", "Color"),
  F("ALPHA", "Big"),
  F('"RED"', "Color"),
  F("PINK", "Color"),
  F("null", "Int!"),
  F("null", "Int"),
  F("[1, null]", "[Int!]"),
  F("[1, null]", "[Int]"),
  F("1", "[Int]"),
  F("1", "[[Int]]"),
  F("[[1], 2]", "[[Int]]"),
  F("$v", "Int", {}),
  F("$v", "Int!", { v: null }),
  F("$v", "Int", { v: null }),
  F("$v", "Int", { v: undefined }),
  F("$v", "Int", { v: "not checked" }),
  F("$v", "Int"),
  F("[$v]", "[Int!]", {}),
  F("[$v]", "[Int]", {}),
  F("[$v, 1]", "[Int]", { v: 3 }),
  F("{x: 1}", "Point"),
  F("{y: 1}", "Point"),
  F("{x: 1, z: 1}", "Point"),
  F("{x: 1, x: 2}", "Point"),
  F("{x: $v}", "Point", { v: undefined }),
  F("{x: 1, y: $v}", "Point", {}),
  F("{x: 1, y: $v}", "Point", { v: null }),
  F("[1]", "Point"),
  F("{a: 1}", "One"),
  F("{a: null}", "One"),
  F('{a: 1, b: "x"}', "One"),
  F("{}", "One"),
  F("{a: $v}", "One", {}),
  F("2147483648", "Int"),
  F("-2147483648", "Int"),
  F("-0", "Int"),
  F("-0", "Float"),
  F("1e400", "Float"),
  F("123456789012345678901234567890", "Float"),
  F("true", "Boolean"),
  F("1", "Boolean"),
  F('"x"', "String"),
  F('"""block"""', "String"),
  F("x", "String"),
  F("{p: {x: 1}}", "Nested"),
  F("{}", "Defaults"),
  F("{h: 1}", "Defaults", undefined, true),
  F("{k: 1}", "JSON", undefined, true),
  F("[1, 2]", "[Odd]", undefined, true),
]
const valueFromAst = fromAstCases.map(({ value, type, variables: vars, lit }) => {
  const node = g.parseValue(value)
  const ty = g.typeFromAST(schema, g.parseType(type))
  const r = g.valueFromAST(node, ty, vars)
  return {
    text: value,
    value: ast(node),
    type,
    ...(vars !== undefined ? { variables: enc(vars) } : {}),
    ...(lit ? { lit: true } : {}),
    result: r === undefined ? null : { value: enc(r) },
  }
})

// ---- scalars: parseValue / parseLiteral --------------------------------------------------------
const scalarValues = [
  1,
  -0,
  1.5,
  2147483647,
  2147483648,
  -2147483649,
  1e21,
  2 ** 53 + 2,
  NaN,
  Infinity,
  -Infinity,
  "1",
  "",
  "x",
  "RED",
  "red",
  true,
  false,
  null,
  undefined,
  [],
  [1],
  {},
  { a: 1 },
  10n,
  new Date(0),
  new Date(NaN),
  "Bluе",
]
const parseValue = []
for (const type of ["Int", "Float", "String", "Boolean", "ID", "Color", "Big"])
  for (const v of scalarValues) {
    let r
    try {
      r = { value: enc(schema.getType(type).parseValue(v)) }
    } catch (e) {
      r = { error: e.message, graphql: e instanceof g.GraphQLError }
    }
    parseValue.push({ type, input: enc(v), result: r })
  }
const literals = [
  "1",
  "-0",
  "1.5",
  "2147483648",
  "-2147483649",
  "1e3",
  '"s"',
  '""',
  "true",
  "null",
  "RED",
  "PINK",
  "red",
  "[1]",
  "{a: 1}",
  '"""b"""',
  "$v",
  "BLU",
  "ALPHA",
]
const parseLiteral = []
for (const type of ["Int", "Float", "String", "Boolean", "ID", "Color", "Big"])
  for (const text of literals) {
    const node = g.parseValue(text)
    let r
    try {
      r = { value: enc(schema.getType(type).parseLiteral(node, undefined)) }
    } catch (e) {
      r = { error: e.message, graphql: e instanceof g.GraphQLError }
    }
    parseLiteral.push({ type, text, value: ast(node), result: r })
  }

write("values.json", {
  ir,
  jsInspect,
  variables,
  arguments: argumentsOut,
  valueFromAst,
  parseValue,
  parseLiteral,
})

// ---- inspect -----------------------------------------------------------------------------------
const nullProto = Object.assign(Object.create(null), { a: 1 })
const inspectValues = [
  undefined,
  null,
  true,
  false,
  0,
  -0,
  1.5,
  -1e-7,
  1e21,
  123456789012,
  NaN,
  Infinity,
  -Infinity,
  "",
  "x",
  'q"\\',
  "\n\t\r\b\f\u0001\u001f\u007f",
  "é😀  ",
  "\ud800",
  "a\udc00b",
  10n,
  -10n,
  new Date(0),
  new Date(NaN),
  new Date(8.64e15),
  new Date(-1e14),
  [],
  [1],
  [undefined, null],
  nums,
  Array.from({ length: 11 }, (_, i) => i),
  [[[]]],
  [[[1]]],
  [[[{}]]],
  [[{ a: 1 }]],
  {},
  { a: 1 },
  { a: undefined, b: "x" },
  { a: { b: {} } },
  { a: { b: { c: 1 } } },
  { a: { b: [] } },
  { a: { b: [1] } },
  { a: [{ b: 1 }] },
  { "": 1, "a b": 2, é: 3 },
  nullProto,
  { d: new Date(0) },
  [new Date(0)],
  { n: 10n },
  jsValues[0],
  jsValues[1],
  [jsValues[1]],
  { x: jsValues[1] },
]
write("inspect.json", {
  jsInspect,
  cases: inspectValues.map((v) => ({ value: enc(v), inspect: inspect(v) })),
})

// ---- introspection and printSchema -------------------------------------------------------------
const deprecatedDirective = (base) =>
  new g.GraphQLSchema({
    ...base.toConfig(),
    directives: [
      ...base.getDirectives(),
      new g.GraphQLDirective({
        name: "old",
        description: "an old one",
        locations: ["FIELD", "QUERY"],
        args: {
          x: { type: g.GraphQLInt, defaultValue: 3 },
          y: { type: g.GraphQLString, deprecationReason: "no y" },
        },
        deprecationReason: "use new",
      }),
    ],
  })
const schemas = {
  values: g.buildSchema(SDL),
  plain: g.buildSchema(`
    type Query { a: Int b(x: Int = 1, y: [String!]! = ["a"]): [String] c: Thing }
    type Thing { id: ID! }
  `),
  rich: g.buildSchema(`
    """The schema"""
    schema { query: Root mutation: Mut subscription: Sub }
    "A node"
    interface Node { id: ID! }
    interface Named implements Node { id: ID! name(upper: Boolean = false @deprecated(reason: "always")): String }
    """
    A user.
      With indented lines and "quotes"
    """
    type User implements Node & Named { id: ID! name(upper: Boolean = false @deprecated(reason: "always")): String friends(first: Int = 10, "after this" after: String): [User!]! old: String @deprecated legacy: Int @deprecated(reason: "Use \`id\`.") }
    type Group implements Node { id: ID! members: [[User]!] }
    union Member = User | Group
    union Empty2 = Group
    enum Role { "the admin" ADMIN USER @deprecated GUEST @deprecated(reason: "gone") }
    scalar Url @specifiedBy(url: "https://example.com/url")
    scalar Plain
    input Filter { "by id" id: ID name: String = "x" @deprecated roles: [Role!] = [ADMIN, GUEST] nested: Filter url: Url }
    input Pick @oneOf { id: ID name: String }
    """
    multi
    line
    """
    directive @tag(name: String! "why" reason: String = "none") repeatable on FIELD_DEFINITION | OBJECT | INTERFACE
    directive @simple on QUERY | FIELD
    type Root { node(id: ID!): Node member(f: Filter, p: Pick): Member users(roles: [Role] = [USER]): [User] url: Url plain: Plain role: Role }
    type Mut { do(x: Int!): Boolean }
    type Sub { tick: Int }
  `),
  names: g.buildSchema(`
    schema { query: Q }
    type Q { x: Int }
  `),
  common: g.buildSchema(`
    type Query { x: Int }
    type Mutation { y: Int }
    type Subscription { z: Int }
    input Empty { a: Int }
    enum E { A }
  `),
  descriptions: g.buildSchema(`
    """
    """
    type Query {
      "short" a: Int
      """
        indented first
      line
      """
      b: Int
      "ends with quote\\"" c: Int
      "ends with backslash\\\\" d: Int
      "has \\"\\"\\" triple" e: Int
      "${"long ".repeat(15)}" f: Int
      " leading space" g: Int
      "has\\u0001control" h: Int
      "trailing newline\\n" i: Int
      "\\nleading newline" j: Int
      "a\\r\\nb" k: Int
      "é unicode 😀" l(
        "arg desc" x: Int
        y: Int
      ): Int
    }
    "Enum!" enum E { "first" A "second" B C }
    input I { "f1" a: Int "f2" b: Int c: Int }
  `),
}
schemas.directiveDeprecation = deprecatedDirective(schemas.plain)

const introspectionQuery = g.getIntrospectionQuery({
  descriptions: true,
  specifiedByUrl: true,
  directiveIsRepeatable: true,
  schemaDescription: true,
  inputValueDeprecation: true,
  oneOf: true,
})
// every field of the introspection types, without and with includeDeprecated
const everything = (dep) => {
  const a = dep ? "(includeDeprecated: true)" : ""
  const tr =
    "kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } }"
  const iv = `name description type { ${tr} } defaultValue isDeprecated deprecationReason`
  return `{
    __schema {
      description
      queryType { name kind } mutationType { name } subscriptionType { name }
      types {
        kind name description specifiedByURL isOneOf ofType { name }
        fields${a} { name description args${a} { ${iv} } type { ${tr} } isDeprecated deprecationReason }
        inputFields${a} { ${iv} }
        interfaces { name kind }
        possibleTypes { name kind }
        enumValues${a} { name description isDeprecated deprecationReason }
      }
      directives${a} { name description isRepeatable locations args${a} { ${iv} } isDeprecated deprecationReason }
    }
  }`
}
const typeQuery = `{
  user: __type(name: "User") { name kind fields { name } }
  nope: __type(name: "Nope") { name }
  query: __type(name: "Query") { name fields(includeDeprecated: true) { name } }
  root: __type(name: "Root") { name fields(includeDeprecated: true) { name } }
  str: __type(name: "String") { name kind specifiedByURL isOneOf fields { name } ofType { name } }
  ti: __type(name: "__Type") { name fields { name args { name defaultValue type { kind name ofType { kind name } } } } }
}`
const run = (s, source) => {
  const r = g.graphqlSync({ schema: s, source })
  if (r.errors) throw new Error(source + ": " + r.errors.map((e) => e.message).join("\n"))
  return r.data
}
const introspection = []
const printed = []
for (const [name, entry] of Object.entries(schemas)) {
  const s = entry.schema ?? entry
  const sir = entry.ir ?? irOf(s)
  introspection.push({
    name,
    ir: sir,
    results: [
      { query: "introspection", deprecated: true, data: run(s, introspectionQuery) },
      { query: "everything", deprecated: false, data: run(s, everything(false)) },
      { query: "everything", deprecated: true, data: run(s, everything(true)) },
      { query: "types", aliases: true, data: run(s, typeQuery) },
    ],
  })
  // (needs the printer: a description, a deprecation reason other than the default, a specifiedBy URL)
  const custom = (t) => !g.isSpecifiedScalarType(t) && !g.isIntrospectionType(t)
  const uses = []
  const visit = (x) => {
    if (x.description != null) uses.push(x)
    if (x.deprecationReason != null && x.deprecationReason !== g.DEFAULT_DEPRECATION_REASON)
      uses.push(x)
    if (x.specifiedByURL != null) uses.push(x)
  }
  if (s.description != null) uses.push(s)
  for (const d of s.getDirectives().filter((d) => !g.isSpecifiedDirective(d))) {
    visit(d)
    d.args.forEach(visit)
  }
  for (const t of Object.values(s.getTypeMap()).filter(custom)) {
    visit(t)
    if (t.getFields)
      for (const f of Object.values(t.getFields())) {
        visit(f)
        ;(f.args ?? []).forEach(visit)
      }
    if (g.isEnumType(t)) t.getValues().forEach(visit)
  }
  printed.push({ name, ir: sir, needsPrinter: uses.length > 0, text: g.printSchema(s) })
}
write("introspection.json", introspection, true)
write("print_schema.json", printed)
console.log("written to", out.pathname)
