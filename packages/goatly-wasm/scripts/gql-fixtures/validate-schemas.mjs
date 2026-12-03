// The schemas of the validation fixtures (validate.mjs).
import { createRequire } from "node:module"
const require = createRequire(new URL("../../../goatly/package.json", import.meta.url))
const g = require("graphql")

const ALL_LOCATIONS = [
  "QUERY",
  "MUTATION",
  "SUBSCRIPTION",
  "FIELD",
  "FRAGMENT_DEFINITION",
  "FRAGMENT_SPREAD",
  "INLINE_FRAGMENT",
  "VARIABLE_DEFINITION",
  "SCHEMA",
  "SCALAR",
  "OBJECT",
  "FIELD_DEFINITION",
  "ARGUMENT_DEFINITION",
  "INTERFACE",
  "UNION",
  "ENUM",
  "ENUM_VALUE",
  "INPUT_OBJECT",
  "INPUT_FIELD_DEFINITION",
]

const camel = (l) => l.toLowerCase().replace(/_(.)/g, (_, c) => c.toUpperCase())

export const MAIN_SDL = `
schema { query: Query mutation: Mutation subscription: Subscription }

${ALL_LOCATIONS.map((l) => `directive @on${camel("_" + l).replace(/^./, (c) => c.toUpperCase())} on ${l}`).join("\n")}
directive @fieldArg(arg: Int, other: String) on FIELD
directive @rep(x: String) repeatable on FIELD | FRAGMENT_SPREAD | INLINE_FRAGMENT | QUERY | VARIABLE_DEFINITION
directive @req(a: Int!, b: String! = "x", c: [Int!]!) on FIELD | QUERY | MUTATION | SUBSCRIPTION | FRAGMENT_DEFINITION | FRAGMENT_SPREAD | INLINE_FRAGMENT | VARIABLE_DEFINITION
directive @withInput(input: ComplexInput, list: [Int], e: Color, one: OneOfInput, nn: Int! = 3) on FIELD | QUERY
directive @everywhere(x: Int) on ${ALL_LOCATIONS.join(" | ")}

"custom JSON"
scalar JSON
scalar Date @specifiedBy(url: "https://example.com/date")

interface Node { id: ID! }
interface Named implements Node { id: ID! name(upper: Boolean): String }
interface Being { name(surname: Boolean): String age: Int }
interface Pet implements Being { name(surname: Boolean): String age: Int owner: Human }
interface Canine implements Pet & Being { name(surname: Boolean): String age: Int owner: Human barkVolume: Int }

type Dog implements Canine & Pet & Being & Node {
  id: ID!
  name(surname: Boolean): String
  age: Int
  owner: Human
  nickname: String
  barkVolume: Int
  barks: Boolean
  doesKnowCommand(dogCommand: DogCommand): Boolean
  isHouseTrained(atOtherHomes: Boolean = true): Boolean
  isAtLocation(x: Int, y: Int): Boolean
  friends(first: Int, after: String): [Dog]
  mother: Dog
  tags: [String!]!
  color: Color
}

type Wolf implements Canine & Pet & Being {
  name(surname: Boolean): String
  age: Int
  owner: Human
  barkVolume: Int
  packSize: Int!
}

type Cat implements Pet & Being {
  name(surname: Boolean): String
  age: Int
  owner: Human
  nickname: String
  meows: Boolean
  meowVolume: Int
  furColor: FurColor
  color: String
}

union CatOrDog = Cat | Dog
union DogOrHuman = Dog | Human
union HumanOrAlien = Human | Alien
union Everything = Dog | Cat | Human | Alien | Wolf

type Human implements Being & Named & Node {
  id: ID!
  name(surname: Boolean, upper: Boolean): String
  age: Int
  pets: [Pet]
  relatives: [Human!]!
  iq: Int
  oldField: String @deprecated(reason: "use iq")
  dog: Dog
}

type Alien implements Being {
  name(surname: Boolean): String
  age: Int
  numEyes: Int
  homePlanet: String
}

enum DogCommand { SIT HEEL DOWN }
enum FurColor { BROWN BLACK TAN SPOTTED NO_FUR UNKNOWN @deprecated(reason: "unknown") }
enum Color { RED GREEN BLUE }

input ComplexInput {
  requiredField: Boolean!
  nonNullField: Boolean! = false
  intField: Int
  stringField: String
  booleanField: Boolean
  stringListField: [String]
  nested: ComplexInput
  color: Color
  deprecatedField: Int @deprecated
}

input OneOfInput @oneOf { a: String b: Int c: ComplexInput d: [Int] }

input DeepInput { list: [[DeepInput!]] value: Int one: OneOfInput }

type ComplicatedArgs {
  intArgField(intArg: Int): String
  nonNullIntArgField(nonNullIntArg: Int!): String
  stringArgField(stringArg: String): String
  booleanArgField(booleanArg: Boolean): String
  enumArgField(enumArg: FurColor): String
  colorArgField(color: Color = RED): String
  floatArgField(floatArg: Float): String
  idArgField(idArg: ID): String
  stringListArgField(stringListArg: [String]): String
  stringListNonNullArgField(stringListNonNullArg: [String!]): String
  complexArgField(complexArg: ComplexInput): String
  oneOfArgField(oneOfArg: OneOfInput): String
  deepArgField(deep: DeepInput): String
  multipleReqs(req1: Int!, req2: Int!): String
  nonNullFieldWithDefault(arg: Int! = 0): String
  multipleOpts(opt1: Int = 0, opt2: Int = 0): String
  multipleOptAndReq(req1: Int!, req2: Int!, opt1: Int = 0, opt2: Int = 0): String
  listOfLists(arg: [[Int!]]!): String
  jsonArgField(j: JSON): String
  dateArgField(d: Date): String
  deprecatedArg(old: Int @deprecated, new: Int): String
}

interface SomeBox { deepBox: SomeBox unrelatedField: String }
type StringBox implements SomeBox {
  scalar: String
  deepBox: StringBox
  unrelatedField: String
  listStringBox: [StringBox]
  stringBox: StringBox
  intBox: IntBox
}
type IntBox implements SomeBox {
  scalar: Int
  deepBox: IntBox
  unrelatedField: String
  listStringBox: [StringBox]
  stringBox: StringBox
  intBox: IntBox
}
interface NonNullStringBox1 { scalar: String! }
type NonNullStringBox1Impl implements SomeBox & NonNullStringBox1 { scalar: String! unrelatedField: String deepBox: SomeBox }
interface NonNullStringBox2 { scalar: String! }
type NonNullStringBox2Impl implements SomeBox & NonNullStringBox2 { scalar: String! unrelatedField: String deepBox: SomeBox }
type Connection { edges: [Edge] }
type Edge { node: Node2 }
type Node2 { id: ID name: String }

type Query {
  human(id: ID): Human
  alien: Alien
  dog: Dog
  cat: Cat
  pet: Pet
  canine: Canine
  catOrDog: CatOrDog
  dogOrHuman: DogOrHuman
  humanOrAlien: HumanOrAlien
  everything: [Everything]
  complicatedArgs: ComplicatedArgs
  node(id: ID!): Node
  nodes(ids: [ID!]!): [Node]
  being: Being
  named: Named
  oldRoot: String @deprecated
  string(arg: String): String
  int(arg: Int): Int
  list: [String]
  nonNullList: [String!]!
  json: JSON
  date: Date
  someBox: SomeBox
  connection: Connection
  withDefaults(a: Int = 1, b: String! = "b", c: [Int!] = [1], d: ComplexInput = {requiredField: true}): String
  deep(input: DeepInput): String
  one(input: OneOfInput!): String
}

type Mutation {
  createDog(name: String!, color: Color): Dog
  setAge(age: Int!): Int
  doThing(input: ComplexInput): String
}

type Subscription {
  newDog: Dog
  newCat(color: FurColor): Cat
  ping: String
  pets(first: Int): [Pet]
}
`

export const MINIMAL_SDL = `
type Query { a: String b(x: Int): String c: Query d(e: Int!): [Query!] }
`

export const SUB_SDL = `
type Query { q: String }
type Subscription { s1: String s2(x: Int): String s3: Sub }
type Sub { a: String b: String }
interface I { a: String }
type Other implements I { a: String }
`

// Query implements an interface (its meta fields aren't its getFields()), a schema with renamed
// roots, types whose names look like suggestions of each other
export const ODD_SDL = `
schema { query: Root mutation: Root }
interface HasA { a: String aa: Int }
interface HasB implements HasA { a: String aa: Int b: String }
interface HasC implements HasB & HasA { a: String aa: Int b: String c: String }
type Root implements HasA { a: String aa: Int root: Root items: [Item] }
type Item implements HasC & HasB & HasA { a: String aa: Int b: String c: String id: ID! }
type Item2 implements HasB & HasA { a: String aa: Int b: String d: [Int] }
type Item3 implements HasA { a: String aa: Int z: Int }
union U = Item | Item2 | Item3 | Root
union Single = Item
enum E { A B C constructor }
input In { a: Int b: In c: [In] constructor: Int! = 0 req: E! }
`

// custom scalars whose parseLiteral throws a GraphQLError (Strict), another error (Odd) or
// returns undefined (Undef); the Rust tests' host answers for them the same way
export const CUSTOM_SDL = `
scalar Strict
scalar Odd
scalar Undef
input In { s: Strict o: Odd u: Undef! list: [Odd!] }
type Query { f(s: Strict, o: Odd, u: Undef, in: In, l: [Strict]): String }
`

function customSchema() {
  const s = g.buildSchema(CUSTOM_SDL)
  s.getType("Strict").parseLiteral = (node) => {
    // (with the value node: the engine reports a thrown GraphQLError at the value; which nodes
    // a JS scalar gave its error isn't known to it)
    throw new g.GraphQLError("Strict rejects literals", { nodes: node })
  }
  s.getType("Odd").parseLiteral = () => {
    throw new Error("odd literal")
  }
  s.getType("Undef").parseLiteral = () => undefined
  return s
}

export function buildSchemas() {
  return {
    custom: customSchema(),
    main: g.buildSchema(MAIN_SDL),
    minimal: g.buildSchema(MINIMAL_SDL),
    sub: g.buildSchema(SUB_SDL),
    odd: g.buildSchema(ODD_SDL),
  }
}
