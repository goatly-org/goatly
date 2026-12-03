import { describe, expect, it } from "vitest"
import {
  GraphQLError,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLString,
  Kind,
  buildSchema,
  execute,
  getIntrospectionQuery,
  graphqlSync,
  parse,
  printSchema,
  specifiedRules,
  validate,
  NoUnusedFragmentsRule,
  type GraphQLSchema,
} from "../src/node/gql"
import {
  executeDocument,
  parseDocument,
  prepareDocument,
  preparedErrors,
  printSchemaText,
} from "../src/node/engine"

/**
 * The engine's GraphQL front end (crate/src/gql in @goatly/wasm) against graphql-js: parsing (the
 * AST resolvers get, syntax errors), validation, variables and arguments, introspection and
 * printSchema give what graphql-js gives, byte for byte.
 */

const errorsOf = (errors: readonly GraphQLError[] | undefined) =>
  JSON.stringify(
    (errors ?? []).map((e) => ({ message: e.message, locations: e.locations, path: e.path })),
  )

const rules = specifiedRules.filter((r) => r !== NoUnusedFragmentsRule)

const SDL = `
  """The schema's description"""
  schema { query: Query }
  "A thing"
  interface Named { name: String }
  interface Entity implements Named { id: ID! name: String }
  type Person implements Entity & Named { id: ID! name: String pets: [Pet!] age(unit: Unit = YEARS): Int best: Pet }
  type Dog implements Named { name: String barks: Boolean nick(short: Boolean!): String }
  type Cat implements Named { name: String meows: Boolean @deprecated(reason: "cats") }
  union Pet = Dog | Cat
  enum Unit { YEARS MONTHS @deprecated DAYS }
  input Filter { name: String = "x\\n" eq: Int ne: [Int!] = [1, 2] nested: Filter unit: Unit = MONTHS }
  input One @oneOf { a: Int b: String }
  scalar Json @specifiedBy(url: "https://example.com/json")
  directive @tag(name: String! = "t") repeatable on FIELD | FRAGMENT_SPREAD | INLINE_FRAGMENT | QUERY
  type Query {
    person(id: ID!): Person
    people(filter: Filter, first: Int = 10, ids: [ID!]): [Person]
    pet: Pet
    named: Named
    one(by: One): String
    json(v: Json): Json
    echo(s: String, i: Int, f: Float, b: Boolean, id: ID, u: Unit, l: [[Int]], o: Filter): String
    old: String @deprecated
  }
`
const schema = buildSchema(SDL)

describe("parsing", () => {
  const VALID = [
    `{ a }`,
    `query Q($a: Int = 1, $b: [String!]! @dir) @x { a(b: $a, c: [1, 2.5e3, "s", true, null, ENUM, { k: $b }]) { ...F ... on T { x } ... @skip(if: true) { y } } }`,
    `fragment F on T @d { x: y(z: """block\n  string""") }`,
    `mutation { a } subscription S { b }`,
    `"described" query Q { a }`,
    `{ a(s: "unicode \\u00e9 \\u{1F600} 😀 é") }`,
    `type T implements A & B @d { f(a: Int = 1): [T!]! } extend schema @x interface I { a: Int } union U = A | B input In { a: Int = 2 } enum E { A B } scalar S directive @d(a: Int) repeatable on FIELD | QUERY`,
    `# comment\n{\r\n  a # trailing\n}`,
  ]
  it("gives graphql-js' AST", () => {
    for (const text of VALID)
      expect(JSON.stringify(parseDocument(text)), text).toBe(JSON.stringify(parse(text)))
  })

  const INVALID = [
    `{`,
    `{ a(`,
    `query { a } }`,
    `{ a(b: $) }`,
    `{ a(b: 01) }`,
    `{ a(b: 1.) }`,
    `{ a(b: "unterminated) }`,
    `{ a(b: "\\x") }`,
    `{ a(b: "\\u{110000}") }`,
    `{ a(b: 'single') }`,
    `{ \u0007 }`,
    `fragment on on T { a }`,
    `{ ...on }`,
    `query Q($a) { a }`,
    `notakeyword { a }`,
    `{ a(b: """ unterminated `,
    `{ a } extend`,
    '{ a(b: "\uD800") }',
  ]
  it("gives graphql-js' syntax errors", () => {
    for (const text of INVALID) {
      let expected: GraphQLError | undefined
      try {
        parse(text)
      } catch (e) {
        expected = e as GraphQLError
      }
      const prepared = prepareDocument(schema, text, {})
      expect(prepared.kind, text).toBe("syntax")
      expect(errorsOf(preparedErrors(prepared)), text).toBe(errorsOf([expected!]))
    }
  })
})

describe("validation", () => {
  const DOCS = [
    `{ person(id: 1) { name nope } }`,
    `{ person { name } }`,
    `{ person(id: "1", extra: 2) { name } }`,
    `{ person(id: "1") }`,
    `{ person(id: "1") { name { x } } }`,
    `{ pet { name } }`,
    `{ pet { ... on Dog { barks } ... on Person { name } } }`,
    `{ named { ... on Pet { __typename } } }`,
    `query($f: Filter) { people(filter: $f, first: "x") { name } }`,
    `query($f: String) { people(filter: { name: $f, eq: 1.5, bogus: 1, unit: WEEKS }) { name } }`,
    `query($x: Int!) { a: person(id: $y) { name } }`,
    `query Q { pet { name } } query Q { pet { name } }`,
    `{ pet { name } } { named { name } }`,
    `fragment F on Person { ...G } fragment G on Person { ...F } { person(id: 1) { ...F } }`,
    `{ person(id: 1) { ...Missing } }`,
    `fragment F on Nope { a } { person(id: 1) { name } }`,
    `fragment F on Unit { a } { person(id: 1) { ...F } }`,
    `{ person(id: 1) { name: age name } }`,
    `{ person(id: 1) { age(unit: YEARS) age(unit: DAYS) } }`,
    `{ pet { ... on Dog { name: barks } ... on Cat { name: meows } } }`,
    `{ person(id: 1) @skip(if: true) @skip(if: false) { name } }`,
    `{ person(id: 1) @unknown { name } }`,
    `query @include(if: true) { person(id: 1) { name } }`,
    `query($a: [Int], $a: Int) { echo(l: [$a]) }`,
    `query($b: Boolean) { echo(b: $b) @include(if: $b) }`,
    `query($i: Int) { echo(s: $i) }`,
    `{ one(by: { a: 1, b: "x" }) one2: one(by: { a: null }) one3: one(by: {}) }`,
    `query($v: Int) { one(by: { a: $v }) }`,
    `{ echo(i: 2147483648, f: "x", b: 1, id: 1.5, u: "YEARS", l: [[1], 2, ["x"]]) }`,
    `{ old person(id: 1) { best { ... on Dog { nick } } } }`,
    `{ dog: pet { ... on Dog { nick(short: null) } } }`,
    `subscription { a: pet { name } b: named { name } }`,
    `{ __schema { types { name fields { name } } } __type(name: "Person") { name } }`,
    `{ __typename person(id: 1) { __typename } }`,
    `type T { a: Int } { person(id: 1) { name } }`,
    `query($o: One) { one(by: $o) }`,
    `{ echo(o: { nested: { nested: { eq: "1" } } }) }`,
    `{ person(id: 1) { pets { ... on Dog { name } ... on Cat { name: barks } } } }`,
  ]
  it("gives graphql-js' errors, with their locations", () => {
    for (const text of DOCS) {
      const expected = validate(schema, parse(text), rules)
      const prepared = prepareDocument(schema, text, { validate: true })
      const actual = prepared.kind === "valid" ? [] : preparedErrors(prepared)
      expect(errorsOf(actual), text).toBe(errorsOf(expected))
    }
  })
})

/** a schema whose fields echo their arguments (JSON) */
const echoSchema: GraphQLSchema = (() => {
  const s = buildSchema(SDL)
  const query = s.getQueryType() as GraphQLObjectType
  const echo = (_: unknown, args: unknown) => JSON.stringify(args)
  for (const f of Object.values(query.getFields())) if (f.type === GraphQLString) f.resolve = echo
  const json = s.getType("Json") as GraphQLScalarType
  json.parseValue = (v: unknown) => {
    if (v === "bad") throw new Error("bad JSON value")
    return { wrapped: v }
  }
  json.parseLiteral = (node: any, vars: any) =>
    node.kind === Kind.STRING
      ? { literal: node.value }
      : node.kind === Kind.VARIABLE
        ? vars?.[node.name.value]
        : undefined
  json.serialize = (v: unknown) => v
  ;(query.getFields().json as any).resolve = (_: unknown, args: any) => args.v
  return s
})()

describe("variables and arguments", () => {
  const CASES: Array<[string, Record<string, unknown>]> = [
    [
      `query($s: String, $i: Int, $f: Float, $b: Boolean, $id: ID, $u: Unit) { echo(s: $s, i: $i, f: $f, b: $b, id: $id, u: $u) }`,
      { s: "x", i: 3, f: 1.5, b: true, id: 7, u: "DAYS" },
    ],
    [`query($i: Int) { echo(i: $i) }`, { i: 2 ** 31 }],
    [`query($i: Int) { echo(i: $i) }`, { i: 1.5 }],
    [`query($i: Int) { echo(i: $i) }`, { i: "1" }],
    [`query($f: Float) { echo(f: $f) }`, { f: Number.NaN }],
    [`query($s: String!) { echo(s: $s) }`, {}],
    [`query($s: String!) { echo(s: $s) }`, { s: null }],
    [`query($s: String = "d") { echo(s: $s) }`, {}],
    [`query($u: Unit) { echo(u: $u) }`, { u: "WEEKS" }],
    [`query($u: Unit) { echo(u: $u) }`, { u: "YEAR" }],
    [`query($l: [[Int]]) { echo(l: $l) }`, { l: 1 }],
    [`query($l: [[Int]]) { echo(l: $l) }`, { l: [[1, null], 2, ["x"]] }],
    [`query($o: Filter) { echo(o: $o) }`, { o: { name: "n", nested: { eq: 1 } } }],
    [`query($o: Filter) { echo(o: $o) }`, { o: { nam: "typo", ne: [null] } }],
    [`query($o: Filter) { echo(o: $o) }`, { o: "notAnObject" }],
    [`query($by: One) { one(by: $by) }`, { by: { a: 1 } }],
    [`query($by: One) { one(by: $by) }`, { by: { a: 1, b: "x" } }],
    [`query($by: One) { one(by: $by) }`, { by: { a: null } }],
    [`query($v: Json) { json(v: $v) }`, { v: [1, { a: 2 }] }],
    [`query($v: Json) { json(v: $v) }`, { v: "bad" }],
    [`{ json(v: "lit") }`, {}],
    [`query($x: Json) { json(v: $x) }`, { x: 4 }],
    [`{ json(v: "lit") }`, {}],
    [`{ echo(o: {}) e2: echo(l: [[1], [2, 3]]) e3: echo(u: MONTHS, id: 12, f: 3) }`, {}],
    [
      `query($s: String) { echo(s: $s) @include(if: false) a: echo(s: "a") @skip(if: false) }`,
      { s: "x" },
    ],
    [
      `query($b: Boolean!) { a: echo(s: "a") @include(if: $b) b: echo(s: "b") @skip(if: $b) }`,
      { b: true },
    ],
    [`query($i: Int, $j: Int) { echo(l: [[$i], [$j]]) }`, { i: 1 }],
    [`query($o: Filter = { eq: 3 }) { echo(o: $o) }`, {}],
    [
      `query(${Array.from({ length: 60 }, (_, i) => `$v${i}: Int!`).join(", ")}) { ${Array.from({ length: 60 }, (_, i) => `a${i}: echo(i: $v${i})`).join(" ")} }`,
      {},
    ],
  ]
  it("coerces them like graphql-js (values and errors)", async () => {
    for (const [text, variables] of CASES) {
      const expected = await execute({
        schema: echoSchema,
        document: parse(text),
        variableValues: variables,
      })
      const prepared = prepareDocument(echoSchema, text)
      expect(prepared.kind, text).toBe("valid")
      const actual = await executeDocument(
        echoSchema,
        (prepared as any).doc,
        variables,
        {},
        undefined,
        { plainObjects: true },
      )
      expect(
        JSON.stringify({ errors: JSON.parse(errorsOf(actual.errors)), data: actual.data }),
        text,
      ).toBe(JSON.stringify({ errors: JSON.parse(errorsOf(expected.errors)), data: expected.data }))
    }
  })
})

describe("introspection and printSchema", () => {
  const query = getIntrospectionQuery({
    descriptions: true,
    specifiedByUrl: true,
    directiveIsRepeatable: true,
    schemaDescription: true,
    inputValueDeprecation: true,
    experimentalDirectiveDeprecation: true,
    oneOf: true,
  })
  for (const [name, s] of [
    ["the test schema", schema],
    ["a minimal schema", buildSchema(`type Query { a: String }`)],
  ] as const) {
    it(`gives graphql-js' introspection of ${name}`, async () => {
      const expected = graphqlSync({ schema: s, source: query })
      const prepared = prepareDocument(s, query)
      const actual = await executeDocument(s, (prepared as any).doc, {}, {}, undefined, {
        plainObjects: true,
      })
      expect(JSON.stringify(actual)).toBe(JSON.stringify({ data: expected.data }))
    })
    it(`prints ${name} like graphql-js`, () => {
      expect(printSchemaText(s)).toBe(printSchema(s))
    })
  }
})
