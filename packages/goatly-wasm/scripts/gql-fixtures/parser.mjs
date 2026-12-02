// graphql-js' parse / print results over a corpus of documents, for the front end's lexer, parser,
// printer and emit tests (crate/src/gql/parser_tests.rs):
//
//   node scripts/gql-fixtures/parser.mjs
//
// writes crate/src/gql/fixtures/parser/*.fixture (JSON, named so that the formatter leaves it
// alone). Each case: { s: source, p: print(doc), a: AST (loc as [start, end], undefined as null),
// t: tokenCount } or { s, e: error message, at: error position }. The corpus: hand-written
// documents (valid and invalid), every prefix and some mutations of large documents (stored as
// operations, with hashes of the printed document and of the AST), and generated lexer inputs
// (characters, numbers, escapes, block strings).
import { createRequire } from "node:module"
import { mkdirSync, writeFileSync } from "node:fs"
// (GOATLY_GRAPHQL_FROM: a package.json whose graphql to use, e.g. the main checkout's from a git
// worktree without node_modules)
const require = createRequire(
  process.env.GOATLY_GRAPHQL_FROM ?? new URL("../../../goatly/package.json", import.meta.url),
)
const g = require("graphql")

const out = new URL("../../crate/src/gql/fixtures/parser/", import.meta.url)
mkdirSync(out, { recursive: true })

const plain = (v) => {
  if (v === undefined) return null
  if (Array.isArray(v)) return v.map(plain)
  if (v !== null && typeof v === "object") {
    const o = {}
    for (const k of Object.keys(v)) o[k] = k === "loc" ? [v.loc.start, v.loc.end] : plain(v[k])
    return o
  }
  return v
}

function run(s, withAst = true) {
  let doc
  try {
    doc = g.parse(s)
  } catch (e) {
    if (!(e instanceof g.GraphQLError)) throw e
    return { s, e: e.message, at: e.positions[0] }
  }
  const c = { s, p: g.print(doc), t: doc.tokenCount }
  if (withAst) c.a = plain(doc)
  return c
}

// ---- hand-written documents ------------------------------------------------------------------

const kitchenSink = `# Copyright (c) 2015-present, Facebook, Inc.

query queryName($foo: ComplexType, $site: Site = MOBILE) @onQuery {
  whoever123is: node(id: [123, 456]) {
    id ,
    ... on User @onInlineFragment {
      field2 {
        id ,
        alias: field1(first:10, after:$foo,) @include(if: $foo) {
          id,
          ...frag @onFragmentSpread
        }
      }
    }
    ... @skip(unless: $foo) {
      id
    }
    ... {
      id
    }
  }
}

mutation likeStory @onMutation {
  like(story: 123) @onField {
    story {
      id @onField
    }
  }
}

subscription StoryLikeSubscription($input: StoryLikeSubscribeInput @onVariableDefinition) @onSubscription {
  storyLikeSubscribe(input: $input) {
    story {
      likers {
        count
      }
      likeSentence {
        text
      }
    }
  }
}

fragment frag on Friend @onFragmentDefinition {
  foo(size: $size, bar: $b, obj: {key: "value", block: """

      block string uses \\"""

  """})
}

{
  unnamed(truthy: true, falsy: false, nullish: null),
  query
}

query { __typename }
`

const describedOps = `"Query description"
query Q("the id" $id: ID! = "x" @dir, """
  block var
  description
""" $n: [Int!]! = [1, 2]) {
  node(id: $id) { id }
}

"""
Fragment description
"""
fragment F on T { a b c }

"mutation" mutation M { m }
"sub" subscription { s }
`

const schemaKitchenSink = `"""This is a description
of the \`Foo\` type."""
schema @onSchema {
  query: QueryType
  mutation: MutationType
}

"""
This is a description of the schema as a whole.
"""
schema {
  query: QueryType
  subscription: SubscriptionType
}

"""
This is a description
of the \`Foo\` type.
"""
type Foo implements Bar & Baz & Two {
  "Description of the \`one\` field."
  one: Type
  """
  This is a description of the \`two\` field.
  """
  two(
    """
    This is a description of the \`argument\` argument.
    """
    argument: InputType!
  ): Type
  """This is a description of the \`three\` field."""
  three(argument: InputType, other: String): Int
  four(argument: String = "string"): String
  five(argument: [String] = ["string", "string"]): String
  six(argument: InputType = {key: "value"}): Type
  seven(argument: Int = null): Type
}

type AnnotatedObject @onObject(arg: "value") {
  annotatedField(arg: Type = "default" @onArgumentDefinition): Type @onField
}

type UndefinedType

extend type Foo {
  seven(argument: [String]): Type
}

extend type Foo @onType

interface Bar {
  one: Type
  four(argument: String = "string"): String
}

interface AnnotatedInterface @onInterface {
  annotatedField(arg: Type @onArgumentDefinition): Type @onField
}

interface UndefinedInterface

extend interface Bar implements Two {
  two(argument: InputType!): Type
}

extend interface Bar @onInterface

interface Baz implements Bar & Two {
  one: Type
  two(argument: InputType!): Type
  four(argument: String = "string"): String
}

union Feed =
  | Story
  | Article
  | Advert

union AnnotatedUnion @onUnion = A | B

union AnnotatedUnionTwo @onUnion = | A | B

union UndefinedUnion

extend union Feed = Photo | Video

extend union Feed @onUnion

scalar CustomScalar

scalar AnnotatedScalar @onScalar

extend scalar CustomScalar @onScalar

enum Site {
  """
  This is a description of the \`DESKTOP\` value
  """
  DESKTOP

  """This is a description of the \`MOBILE\` value"""
  MOBILE

  "This is a description of the \`WEB\` value"
  WEB
}

enum AnnotatedEnum @onEnum {
  ANNOTATED_VALUE @onEnumValue
  OTHER_VALUE
}

enum UndefinedEnum

extend enum Site {
  VR
}

extend enum Site @onEnum

input InputType {
  key: String!
  answer: Int = 42
}

input AnnotatedInput @onInputObject {
  annotatedField: Type @onInputFieldDefinition
}

input UndefinedInput

extend input InputType {
  other: Float = 1.23e4 @onInputFieldDefinition
}

extend input InputType @onInputObject

"""
This is a description of the \`@skip\` directive
"""
directive @skip(
  """This is a description of the \`if\` argument"""
  if: Boolean! @onArgumentDefinition
) on FIELD | FRAGMENT_SPREAD | INLINE_FRAGMENT

directive @include(if: Boolean!)
  on FIELD
   | FRAGMENT_SPREAD
   | INLINE_FRAGMENT

directive @include2(if: Boolean!) on
  | FIELD
  | FRAGMENT_SPREAD
  | INLINE_FRAGMENT

directive @myRepeatableDir(name: String!) repeatable on
  | OBJECT
  | INTERFACE

directive @onDefs on DIRECTIVE_DEFINITION | VARIABLE_DEFINITION | SCHEMA | ARGUMENT_DEFINITION | ENUM_VALUE | INPUT_FIELD_DEFINITION | QUERY | MUTATION | SUBSCRIPTION | FRAGMENT_DEFINITION | FIELD_DEFINITION | SCALAR | UNION | ENUM | INPUT_OBJECT

extend schema @onSchema

extend schema @onSchema {
  subscription: SubscriptionType
}
`

const longArgs = `{
  short(a: 1, b: 2)
  aVeryLongFieldNameThatGoesOnAndOn(firstArgument: "a long string value", secondArgument: 12345)
  exactly(a: "1234567890123456789012345678901234567890123456789012345678901234567")
  exactly2(a: "12345678901234567890123456789012345678901234567890123456789012345678")
  withBlock(a: """multi
  line""", b: 1)
  nested { deeper(arg: {a: [1, 2, {b: "c"}], d: $e}, other: ENUM_VALUE) { x } }
  emoji(a: "😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀")
  emojiLong(a: "😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀")
}
query Long($aVeryLongVariableName: String = "a long default value", $another: [Int!]! = [1, 2, 3]) { a }
query MultiVar("described" $a: Int, $b: Int) { a }
type T {
  f(a: Int, "described" b: Int): Int
  g(aVeryLongArgumentName: String = "some long default value", anotherOne: [Int!]! = [1, 2, 3]): Int
}
directive @d("x" a: Int) on FIELD
`

const blockStrings = [
  `{ f(a: """""") }`,
  `{ f(a: """ """) }`,
  `{ f(a: """\n""") }`,
  `{ f(a: """  leading space""") }`,
  `{ f(a: """\tleading tab""") }`,
  `{ f(a: """trailing quote"""") }`,
  `{ f(a: """trailing quote" """) }`,
  `{ f(a: """trailing quote\\"""""") }`,
  `{ f(a: """trailing \\""" quotes""") }`,
  `{ f(a: """\\"""""") }`,
  `{ f(a: """trailing slash\\""") }`,
  `{ f(a: """a\r\nb\rc\nd""") }`,
  `{ f(a: """\n\n   indented\n     more\n   back\n\n""") }`,
  `{ f(a: """first\n   second\n  third""") }`,
  `{ f(a: """   \n   \n""") }`,
  `{ f(a: """${"x".repeat(70)}""") }`,
  `{ f(a: """${"x".repeat(71)}""") }`,
  `{ f(a: """${"😀".repeat(35)}""") }`,
  `{ f(a: """${"😀".repeat(36)}""") }`,
  `{ f(a: """contains "" and " quotes""") }`,
  `{ f(a: """unicode é ☃ 😀 \\u0041 not escaped""") }`,
  `{ f(a: """ctrl \u0001 \u0007 \u007f""") }`,
  `{ f(a: """   all\n   indented""") }`,
  `{ f(a: """\n  x\n\ty\n""") }`,
  `{ f(a: """a\n\n\nb""") }`,
  `{ f(a: """\\""") }`,
  `{ f(a: """\\\\""") }`,
  `{ f(a: """"""") }`,
  `{ f(a: """ " """) }`,
  `type T { "desc" f: Int """\n  block\n    desc\n""" g: Int }`,
  `"""\n  multi\n  line\n"""\ntype T { """\n  nested\n    block\n  """\n  f("""arg\ndesc""" a: Int): Int }`,
  `{ a { b { c(x: """\n      deep\n        block\n    """) } } }`,
]

const strings = [
  `{ f(a: "") }`,
  `{ f(a: "simple") }`,
  `{ f(a: " white space ") }`,
  `{ f(a: "quote \\"") }`,
  `{ f(a: "escaped \\n\\r\\b\\t\\f") }`,
  `{ f(a: "slashes \\\\ \\/") }`,
  `{ f(a: "unicode \\u1234\\u5678\\u90AB\\uCDEF") }`,
  `{ f(a: "unicode \\u{1234}\\u{5678}\\u{90AB}\\u{CDEF}") }`,
  `{ f(a: "string with unicode escape \\u{1F600} and \\u{0}") }`,
  `{ f(a: "surrogate pair \\uD83D\\uDE00") }`,
  `{ f(a: "lowercase surrogate pair \\ud83d\\ude00") }`,
  `{ f(a: "raw unicode é ☃ 😀") }`,
  `{ f(a: "control \u0001\u0007\u001f\u007f\u0080\u009f\u00a0") }`,
  `{ f(a: "tab\tinside") }`,
  `{ f(a: "\\u0000\\u001F\\u007F\\u0080\\u009F\\u00A0") }`,
  `{ f(a: "\\u{10FFFF}") }`,
  `{ f(a: "\\u{000000041}") }`,
  `{ f(a: "\\u{00000041}") }`,
  `{ f(a: "\\uFEFF") }`,
  `{ f(a: "\\u2028\\u2029") }`,
]

const valid = [
  kitchenSink,
  describedOps,
  schemaKitchenSink,
  longArgs,
  ...blockStrings,
  ...strings,
  `{ a }`,
  `{a}`,
  `\uFEFF{ a }`,
  `{ a }\uFEFF`,
  `{ \uFEFFa }`,
  `query { a }`,
  `query Q { a }`,
  `query Q @d { a }`,
  `query @d { a }`,
  `query ($a: Int) { a }`,
  `mutation { a }`,
  `subscription { a }`,
  `{ a: b }`,
  `{ a: b(c: d) }`,
  `{ a, b, c }`,
  `,,,{,,a,,},,,`,
  `{ a }\r\n{ b }\r{ c }\n{ d }`,
  `# comment only before\n{ a } # trailing comment`,
  `{ a # comment\n b }`,
  `{ a #\r b }`,
  `{ a # é ☃ 😀\n}`,
  `{ ...F }`,
  `{ ...F @d }`,
  `{ ... on T { a } }`,
  `{ ... @d { a } }`,
  `{ ... { a } }`,
  `{ ...on }`.replace("...on", "... on T { on }"),
  `{ on: on(on: on) @on(on: on) { on } }`,
  `fragment F on T { a }`,
  `fragment F on T @d { a }`,
  `fragment on on on { on }`.replace("fragment on on on", "fragment onx on on"),
  `{ f(a: 1, b: -1, c: 0, d: -0, e: 1.5, f: -1.5e10, g: 1E3, h: 1e+3, i: 1e-3, j: 0.0, k: 123456789012345678901234567890) }`,
  `{ f(a: true, b: false, c: null, d: ENUM, e: $v, f: [], g: {}, h: [[]], i: {a: {b: {c: []}}}) }`,
  `{ f(a: [1 2 3], b: {x: 1 y: 2}) }`,
  `query ($a: [[Int!]!] = [[1]], $b: B! = {a: 1} @d @e(f: 1)) { a }`,
  `query ($a: Int = null, $b: E = ENUM, $c: String = """x""") { a }`,
  `{ a @d(a: 1) @e @f(b: [1], c: {d: 1}) }`,
  `{ __typename __schema { types { name } } }`,
  `{ a { b { c { d { e { f { g } } } } } } }`,
  `{ f(arg: "é", b: "😀") }`,
  `{ é: a }`.replace("é", "e"),
  `query Q { a } query R { b } fragment F on T { c } { d }`,
  `scalar S`,
  `"d" scalar S @a @b`,
  `type T`,
  `type T implements I`,
  `type T implements & I & J`,
  `type T implements I & J @d { f: Int }`,
  `type T { f(a: Int = 1 @d, b: [String!]! = ["x"]): [T!]! @d }`,
  `interface I implements J { f: Int }`,
  `union U`,
  `union U = A`,
  `union U = | A | B`,
  `union U @d = A | B`,
  `enum E { A B C }`,
  `enum E { "a" A @d "b" B }`,
  `enum E { truex nullx falsex }`,
  `input I { a: Int = 1, b: [I] }`,
  `directive @d on FIELD`,
  `directive @d repeatable on FIELD | QUERY`,
  `directive @d(a: Int = 1) on | FIELD`,
  `"desc" directive @d on FIELD`,
  `schema { query: Q }`,
  `schema @d { query: Q mutation: M subscription: S }`,
  `extend schema @d`,
  `extend schema { query: Q }`,
  `extend scalar S @d`,
  `extend type T implements I`,
  `extend type T @d`,
  `extend type T { f: Int }`,
  `extend interface I implements J`,
  `extend interface I @d`,
  `extend interface I { f: Int }`,
  `extend union U @d`,
  `extend union U = A`,
  `extend enum E @d`,
  `extend enum E { A }`,
  `extend input I @d`,
  `extend input I { a: Int }`,
  `type Query { a: Int }\n\nextend type Query { b: Int }\n\n{ a }`,
  `{ a(b: "x"), c(d: """y""") }`,
  `query Q($a: Int = 1, $b: Int = 2) @d(a: $x) { a }`.replace("$x", "1"),
  "{ a\t}",
  "{\u00a0a }".replace("\u00a0", " "),
  `{ f(a: "${"x".repeat(1000)}") }`,
  `{ f(a: ${"[".repeat(50)}1${"]".repeat(50)}) }`,
  `{ f(a: ${"{a: ".repeat(50)}1${"}".repeat(50)}) }`,
  `{ ${"a { ".repeat(100)}b${" }".repeat(100)} }`,
  `query (${'"d" $a: Int'}) { a }`,
  `query ("""\n  multi\n""" $a: Int, "x" $b: Int) { a }`,
  `query Q("""\nmultiline var desc\n""" $a: Int) { a }`,
  `fragment F on T @a @b { ...G }`,
  `"""\nop desc\n"""\nquery { a }`,
  `"x" query { a }`,
  `"x" fragment F on T { a }`,
]

const invalid = [
  ``,
  ` `,
  `# only a comment`,
  `{`,
  `}`,
  `{}`,
  `{ a`,
  `{ a }}`,
  `{ a(`,
  `{ a() }`,
  `{ a(b) }`,
  `{ a(b:) }`,
  `{ a(b: 1 }`,
  `{ a: }`,
  `{ a: 1 }`,
  `{ ... }`,
  `{ ...on }`,
  `{ ... on }`,
  `{ ... on T }`,
  `{ ...F( }`,
  `{ a @ }`,
  `{ a @d( }`,
  `{ a @1 }`,
  `query`,
  `query Q`,
  `query Q(`,
  `query Q() { a }`,
  `query Q($) { a }`,
  `query Q($a) { a }`,
  `query Q($a:) { a }`,
  `query Q($a: Int =) { a }`,
  `query Q($a: Int = $b) { a }`,
  `query Q($a: Int = [$b]) { a }`,
  `query Q($a: Int = {a: $b}) { a }`,
  `query Q($a: Int = $) { a }`,
  `query Q($a: Int = $1) { a }`,
  `query Q($a: Int @d(a: $b)) { a }`,
  `query Q($a: [Int) { a }`,
  `query Q($a: Int!!) { a }`,
  `query Q($a: !) { a }`,
  `query Q { a } extra`,
  `queryx { a }`,
  `Query { a }`,
  `fragment`,
  `fragment F`,
  `fragment F on`,
  `fragment F on T`,
  `fragment on on T { a }`,
  `fragment "on" on T { a }`,
  `fragment F T { a }`,
  `fragment F on T @d`,
  `"desc" { a }`,
  `"desc"`,
  `"desc" "other" type T`,
  `"desc" extend type T @d`,
  `"desc" notakeyword`,
  `"desc" 123`,
  `"""desc""" { a }`,
  `extend`,
  `extend foo`,
  `extend directive @d @e`,
  `extend schema`,
  `extend schema {}`,
  `extend scalar S`,
  `extend type T`,
  `extend interface I`,
  `extend union U`,
  `extend enum E`,
  `extend input I`,
  `extend type T {}`,
  `schema`,
  `schema {}`,
  `schema { query }`,
  `schema { query: }`,
  `schema { foo: Bar }`,
  `schema { "query": Q }`,
  `scalar`,
  `scalar 1`,
  `type`,
  `type T {}`,
  `type T { f }`,
  `type T { f: }`,
  `type T { f(): Int }`,
  `type T { f(a): Int }`,
  `type T { f(a: Int = $v): Int }`,
  `type T implements`,
  `type T implements & { f: Int }`,
  `type T implements I & { f: Int }`,
  `type T implements I, J { f: Int }`,
  `interface I {`,
  `union U =`,
  `union U = |`,
  `union U = A |`,
  `union U = A | | B`,
  `enum E {}`,
  `enum E { true }`,
  `enum E { false }`,
  `enum E { null }`,
  `enum E { "d" "true" }`,
  `enum E { "d" "x" }`,
  `enum E { 1 }`,
  `input I {}`,
  `input I { a }`,
  `input I { a: Int = }`,
  `directive`,
  `directive d on FIELD`,
  `directive @d`,
  `directive @d on`,
  `directive @d on FOO`,
  `directive @d on FIELD | FOO`,
  `directive @d on field`,
  `directive @d repeatable`,
  `directive @d @e on FIELD`,
  `directive @d on FIELD |`,
  `directive @d(a: Int @x(b: $v)) on FIELD`,
  `{ a(b: [1, $c, {d: [}) }`,
  `{ a(b: {c}) }`,
  `{ a(b: {c: }) }`,
  `{ a(b: {1: 2}) }`,
  `{ a(b: [1 2 3 }`,
  `{ a(b: ) }`,
  `{ a(b: :) }`,
  `{ a(b: !) }`,
  `{ a(b: ...) }`,
  `{ a(b: &) }`,
  `{ a(b: |) }`,
  `{ a(b: =) }`,
  `{ a(b: @) }`,
  `{ a(b: ]) }`,
  `{ a(b: }) }`,
  `{ a(b: )) }`,
  `{ a | b }`,
  `{ a & b }`,
  `{ a = b }`,
  `{ a ! }`,
  `{ $a }`,
  `{ [a] }`,
  `{ "a" }`,
  `{ """a""" }`,
  `{ 1 }`,
  `{ 1.5 }`,
  `!`,
  `$`,
  `&`,
  `(`,
  `)`,
  `...`,
  `:`,
  `=`,
  `@`,
  `[`,
  `]`,
  `|`,
  `123`,
  `1.5`,
  `"str"`,
  `"""block"""`,
  `"multi\nline"`,
  `"""multi\nline"""`,
  `"str with \\"quote\\" inside"`,
  `"str with é ☃ 😀"`,
  `"""block with é ☃ 😀"""`,
  `"\\u00e9 escaped"`,
  `"\\uD83D\\uDE00 pair"`,
  `"\\u{1F600} braced"`,
  `name`,
  `true`,
  `null`,
  // lexer errors
  `{ a(b: "unterminated) }`,
  `{ a(b: "unterminated`,
  `{ a(b: "line\nbreak") }`,
  `{ a(b: "cr\rbreak") }`,
  `{ a(b: """unterminated) }`,
  `{ a(b: """unterminated\n\n`,
  `{ a(b: "\\x") }`,
  `{ a(b: "\\") }`,
  `{ a(b: "\\`,
  `{ a(b: "\\u") }`,
  `{ a(b: "\\u1") }`,
  `{ a(b: "\\u12") }`,
  `{ a(b: "\\u123") }`,
  `{ a(b: "\\u123x") }`,
  `{ a(b: "\\uXXXX") }`,
  `{ a(b: "\\u{") }`,
  `{ a(b: "\\u{}") }`,
  `{ a(b: "\\u{x}") }`,
  `{ a(b: "\\u{12") }`,
  `{ a(b: "\\u{110000}") }`,
  `{ a(b: "\\u{D800}") }`,
  `{ a(b: "\\u{DFFF}") }`,
  `{ a(b: "\\u{FFFFFFFF}") }`,
  `{ a(b: "\\u{0000000041}") }`,
  `{ a(b: "\\u{00000000041}") }`,
  `{ a(b: "\\u{7FFFFFFF}") }`,
  `{ a(b: "\\u{80000000}") }`,
  `{ a(b: "\\u{1F600") }`,
  `{ a(b: "\\uD800") }`,
  `{ a(b: "\\uDC00") }`,
  `{ a(b: "\\uD800\\u0041") }`,
  `{ a(b: "\\uD800\\uD800") }`,
  `{ a(b: "\\uD800\\") }`,
  `{ a(b: "\\uD800\\u") }`,
  `{ a(b: "\\uD800\\uDC0") }`,
  `{ a(b: "\\uD800x") }`,
  `{ a(b: "\\uDBFF\\uDFFF") }`,
  `{ a(b: "\\u{D83D}\\u{DE00}") }`,
  `{ a(b: "\\é") }`,
  `{ a(b: "\\😀") }`,
  `{ a(b: "\\u😀") }`,
  `{ a(b: "\\u1😀") }`,
  `{ a(b: "\\u12😀") }`,
  `{ a(b: "\\u123😀") }`,
  `{ a(b: "\\u{😀}") }`,
  `{ a(b: "\\u{1😀}") }`,
  `{ a(b: "\\u{12345678😀}") }`,
  `{ a(b: "\\u{1234567😀}") }`,
  `{ a(b: "\\u{123é") }`,
  `{ a(b: 'single') }`,
  `'`,
  `{ a(b: 00) }`,
  `{ a(b: 01) }`,
  `{ a(b: -01) }`,
  `{ a(b: 1.) }`,
  `{ a(b: 1.a) }`,
  `{ a(b: .5) }`,
  `{ a(b: -.5) }`,
  `{ a(b: 1e) }`,
  `{ a(b: 1e+) }`,
  `{ a(b: 1ex) }`,
  `{ a(b: 1.5e) }`,
  `{ a(b: 1.2.3) }`,
  `{ a(b: 1a) }`,
  `{ a(b: 1_) }`,
  `{ a(b: 0x1) }`,
  `{ a(b: -) }`,
  `{ a(b: -a) }`,
  `{ a(b: 1é) }`,
  `{ a(b: 1😀) }`,
  `{ a(b: 1.e1) }`,
  `{ a(b: 1`,
  `{ a(b: 1.`,
  `{ a(b: 1e`,
  `{ a(b: -`,
  `{ a(b: 0`,
  `{ a(b: 12345.6789e-10x) }`,
  `{ a .b }`,
  `{ a .. b }`,
  `{ a ....b }`,
  `..`,
  `.`,
  `{ a ? }`,
  `{ a ~ }`,
  `{ a % }`,
  `{ a ^ }`,
  `{ a * }`,
  `{ a + }`,
  `{ a ; }`,
  `{ a < }`,
  `{ a > }`,
  `{ a / }`,
  `{ a \\ }`,
  "{ a ` }",
  `{ a \u0000 }`,
  `{ a \u0007 }`,
  `{ a \u000b }`,
  `{ a \u000c }`,
  `{ a \u001f }`,
  `{ a \u007f }`,
  `{ a \u0080 }`,
  `{ a \u00a0 }`,
  `{ a é }`,
  `{ a ☃ }`,
  `{ a 😀 }`,
  `{ a \u2028 }`,
  `{ a \ufffe }`,
  `{ a \uffff }`,
  `{ a \u{10ffff} }`.replace("\\u{10ffff}", String.fromCodePoint(0x10ffff)),
  `{ é }`,
  `{ aé }`,
  `{ a(é: 1) }`,
  `é`,
  `😀`,
  `😀 { a }`,
  `{ a } 😀`,
  `{ a: "😀😀" b: é }`,
  `"😀😀" é`,
  `"""😀\n😀""" é`,
  `{ a(b: "😀" c: 1.x) }`,
  // lone surrogates (raw)
  `\uD800`,
  `\uDC00`,
  `{ a \uD800 }`,
  `{ a \uDBFF\uDBFF }`,
  `{ a \uDC00\uD800 }`,
  `{ a(b: "\uD800") }`,
  `{ a(b: "x\uDC00y") }`,
  `{ a(b: """\uD800""") }`,
  `{ a(b: """x\n\uDFFF""") }`,
  `{ a # comment \uD800 with lone surrogate\n}`,
  `{ a # comment \uD83D\uDE00 with pair\n}`,
  `{ a(b: "\\u\uD800") }`,
  `{ a(b: "\\u{\uD800}") }`,
  `{ a(b: "\\\uD800") }`,
  `{ a(b: 1\uD800) }`,
  `{ a(b: -\uD800) }`,
  `{ a(b: 0\uDC00) }`,
  `{ \uD800a }`,
  `"\uD800`,
  `{ a(b: "\uD83D\uDE00\uD800") }`,
]

// a document that is valid for each comment-terminating lone surrogate check
const validWithSurrogates = [`{ a(b: "\uD83D\uDE00") }`, `# \uD83D\uDE00\n{ a }`]

// ---- generated ---------------------------------------------------------------------------------

// (as operations on the large documents: [base, op, i] with op 0 = the prefix of length i, 1 = the
// deletion of unit i, 2 = an insertion of inserts[i % inserts.length] at i; or a source)
const generated = []
const bases = [kitchenSink, describedOps, schemaKitchenSink, longArgs]
const inserts = [
  "{",
  "}",
  "(",
  ")",
  '"',
  "$",
  "@",
  "!",
  ":",
  "=",
  "[",
  "]",
  "|",
  "&",
  "...",
  "1",
  "x",
  "#",
  "\n",
  '"""',
  "é",
  "\uD800",
  "'",
  ".",
]
const applyOp = ([b, op, i]) => {
  const doc = bases[b]
  if (op === 0) return doc.slice(0, i)
  if (op === 1) return doc.slice(0, i) + doc.slice(i + 1)
  return doc.slice(0, i) + inserts[i % inserts.length] + doc.slice(i)
}
// every prefix of the large documents
bases.forEach((doc, b) => {
  for (let i = 0; i < doc.length; i++) generated.push([b, 0, i])
})
// every one-unit deletion, and insertions every 3 units, of the large documents
bases.forEach((doc, b) => {
  for (let i = 0; i < doc.length; i++) generated.push([b, 1, i])
  for (let i = 0; i < doc.length; i += 3) generated.push([b, 2, i])
})
// every character in several contexts
const chars = []
for (let c = 0; c < 128; c++) chars.push(String.fromCharCode(c))
chars.push(
  "\u0080",
  "\u009f",
  "\u00a0",
  "é",
  "\u2028",
  "\ufeff",
  "\ufffd",
  "\uffff",
  "😀",
  "\uD800",
  "\uDBFF",
  "\uDC00",
  "\uDFFF",
  String.fromCodePoint(0x10ffff),
)
for (const c of chars) {
  generated.push(
    c,
    `{ a ${c} }`,
    `{ a(b: "${c}") }`,
    `{ a(b: """${c}""") }`,
    `# ${c}\n{ a }`,
    `{ a(b: "\\${c}") }`,
    `{ a(b: 1${c}) }`,
    `{ a(b: "\\u{${c}}") }`,
    `{ a(b: "\\u00${c}") }`,
    `{ a(b: "\\uD800\\u${c}") }`,
    `{ ${c}a }`,
    `{ a${c} }`,
  )
}
// number-ish sequences
const numChars = ["-", "0", "1", ".", "e", "E", "+", "a", "_", " "]
const seqs = [""]
for (let len = 1; len <= 4; len++) {
  for (const s of seqs.filter((x) => x.length === len - 1))
    for (const c of numChars) seqs.push(s + c)
}
for (const s of seqs) if (s) generated.push(`{ a(b: ${s}) }`)
// escape sequences
const hexish = [
  "0",
  "1",
  "9",
  "a",
  "A",
  "f",
  "F",
  "g",
  "D8",
  "DC",
  "{",
  "}",
  "\\",
  "u",
  "D800",
  "DC00",
  "10FFFF",
  "110000",
  "FFFFFFFF",
]
for (const a of hexish)
  for (const b of hexish)
    generated.push(
      `{ a(b: "\\u${a}${b}") }`,
      `{ a(b: "\\u{${a}${b}") }`,
      `{ a(b: "\\u{${a}${b}}") }`,
    )
// block strings: indentation and line endings
const lineParts = ["", " ", "  ", "\t", "x", " x", "  x", '"', "\\", '\\"""', "😀"]
const ends = ["\n", "\r\n", "\r"]
for (const a of lineParts)
  for (const b of lineParts)
    for (const e of ends) {
      generated.push(`{ a(b: """${a}${e}${b}""") }`, `{ a(b: """${e}${a}${e}  ${b}${e}""") }`)
    }

// (the "valid" and "invalid" lists hold a few edge cases of the other kind: each case says what
// graphql-js did)
const valids = [...valid, ...validWithSurrogates].map((s) => run(s))
const invalids = invalid.map((s) => run(s))
const seen = new Set([...valid, ...invalid])
// FNV-1a (32 bits) of the UTF-8 bytes of a string
const fnv = (str) => {
  let h = 0x811c9dc5
  for (const byte of Buffer.from(str, "utf8")) h = Math.imul(h ^ byte, 0x01000193) >>> 0
  return h
}
// generated cases: the printed document and the AST (JSON.stringify of it) as hashes
const gen = []
for (const x of generated) {
  const s = typeof x === "string" ? x : applyOp(x)
  if (seen.has(s)) continue
  seen.add(s)
  const c = run(s)
  if (typeof x !== "string") {
    delete c.s
    c.g = x
  }
  if (c.p !== undefined) {
    c.ph = fnv(c.p)
    c.ah = fnv(JSON.stringify(c.a))
    delete c.p
    delete c.a
  }
  gen.push(c)
}

// ---- printString / printBlockString ------------------------------------------------------------

const printStrings = []
const pieces = [
  "",
  "a",
  " ",
  "  ",
  "\t",
  "\n",
  "\r",
  "\r\n",
  '"',
  '""',
  '"""',
  "\\",
  '\\"""',
  "é",
  "😀",
  "\u0000",
  "\u0007",
  "\u000b",
  "\u001f",
  "\u007f",
  "\u0080",
  "\u009f",
  "\u00a0",
  "\u2028",
  "\uD800",
  "\uDC00",
  "x".repeat(70),
]
for (const a of pieces)
  for (const b of pieces) {
    printStrings.push(a + b, a + "\n" + b, " " + a + b, a + b + '"')
  }
let seed = 1
const rand = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n)
for (let i = 0; i < 500; i++) {
  let s = ""
  const n = rand(12)
  for (let j = 0; j < n; j++) s += pieces[rand(pieces.length)]
  printStrings.push(s)
}
const blockString = require("graphql/language/blockString.js")
const strCases = [...new Set(printStrings)].map((s) => ({
  s,
  ps: require("graphql/language/printString.js").printString(s),
  pb: blockString.printBlockString(s),
  pbm: blockString.printBlockString(s, { minimize: true }),
  pab: blockString.isPrintableAsBlockString(s),
}))

writeFileSync(new URL("valid.fixture", out), JSON.stringify(valids))
writeFileSync(new URL("invalid.fixture", out), JSON.stringify(invalids))
writeFileSync(new URL("generated.fixture", out), JSON.stringify({ bases, inserts, cases: gen }))
writeFileSync(new URL("strings.fixture", out), JSON.stringify(strCases))
console.log(
  `valid ${valids.length}, invalid ${invalids.length}, generated ${gen.length} (${gen.filter((c) => !c.e).length} valid), strings ${strCases.length}`,
)
