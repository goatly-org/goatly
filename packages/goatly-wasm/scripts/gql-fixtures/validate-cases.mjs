// Hand-written documents for the validation fixtures (validate.mjs): [schema, document] pairs,
// modeled on the rules' implementations (graphql-js' own rule tests aren't in its npm package).

const main = (q) => ["main", q]
const minimal = (q) => ["minimal", q]
const sub = (q) => ["sub", q]
const odd = (q) => ["odd", q]
const custom = (q) => ["custom", q]

export const CASES = [
  // ---- valid documents ----
  main(`{ dog { name } }`),
  main(`query Q($id: ID) { human(id: $id) { name pets { name ... on Dog { barks } } } }`),
  main(`{ __typename dog { __typename ...F } } fragment F on Dog { name owner { name } }`),
  main(`{ __schema { queryType { name } } __type(name: "Dog") { name fields { name } } }`),
  main(`mutation M { createDog(name: "x") { id } } subscription S { newDog { name } }`),
  main(
    `query ($a: Int = 3, $b: [String!] = ["a"]) { int(arg: $a) dog { tags } complicatedArgs { stringListNonNullArgField(stringListNonNullArg: $b) } }`,
  ),

  // ---- ExecutableDefinitionsRule ----
  main(
    `{ dog { name } } type Foo { a: String } extend type Dog { x: Int } schema { query: Query } extend schema @onSchema directive @d on FIELD scalar S enum E { A } input I { a: Int } union U = Dog interface X { a: Int }`,
  ),
  main(`type Query { a: Foo b: Int } extend scalar JSON @onScalar`),
  main(`extend schema { subscription: Subscription } fragment F on Dog { name }`),

  // ---- UniqueOperationNamesRule / LoneAnonymousOperationRule ----
  main(
    `query A { dog { name } } query A { cat { name } } mutation A { setAge(age: 1) } subscription A { ping }`,
  ),
  main(`query A { dog { name } } fragment A on Dog { name } query B { ...A }`),
  main(`{ dog { name } } { cat { name } } query X { alien { name } }`),
  main(`{ dog { name } } fragment F on Dog { name }`),
  main(`{ a: dog { name } } mutation { setAge(age: 2) }`),

  // ---- SingleFieldSubscriptionsRule ----
  main(`subscription { newDog { name } ping }`),
  main(`subscription S { newDog { name } ping pets { name } }`),
  main(`subscription S { ping ping }`),
  main(`subscription S { a: ping b: ping }`),
  main(`subscription S { __typename }`),
  main(`subscription { ...F ping } fragment F on Subscription { newDog { name } newCat { name } }`),
  main(`subscription { ... on Subscription { ping newDog { name } } }`),
  main(`subscription { ping @skip(if: true) newDog { name } }`),
  main(`subscription { ping @include(if: false) newDog { name } }`),
  main(`subscription S($v: Boolean!) { ping @skip(if: $v) newDog { name } }`),
  main(`subscription S { ping @skip(if: null) newDog { name } }`),
  main(`subscription S { ping @skip(if: "yes") newDog { name } }`),
  main(`subscription S { ping @skip newDog { name } }`),
  main(`subscription S { ping @include(if: [true]) newDog { name } }`),
  main(`subscription S { ping @skip(if: false, if: true) newDog { name } }`),
  main(`subscription S { ping @skip(if: true, if: false) newDog { name } }`),
  main(`subscription S { ...F ...F } fragment F on Subscription { ping }`),
  main(
    `subscription S { ...F @skip(if: true) ping } fragment F on Subscription { newDog { name } }`,
  ),
  main(`subscription S { ... on Dog { name } ping }`),
  main(`subscription S { ...Missing ping }`),
  main(`subscription S { ...D ping } fragment D on Dog { name }`),
  main(`subscription S { __schema { queryType { name } } __type(name: "x") { name } }`),
  main(`subscription A { ping } subscription B { newDog { name } newCat { name } }`),
  minimal(`subscription { a b }`),
  sub(`subscription { ... on I { a } s1 }`),
  sub(`subscription { s1 s2(x: 1) s3 { a } }`),
  sub(`subscription { s3 { a b } }`),
  sub(`subscription { __typename s1 }`),

  // ---- KnownTypeNamesRule ----
  main(`query ($a: Unknown, $b: [Strin!], $c: Dgo) { dog { name } }`),
  main(`{ dog { ... on Dgo { name } ...F } } fragment F on Humna { name }`),
  main(
    `type T { a: String b: Strng c: Int d: __Type e: Foo } input I { x: Date y: Datee } union U = Dog | Dgo`,
  ),
  main(`extend type Foo { a: Unknwn } schema { query: Qery }`),
  main(`directive @x(a: Strin) on FIELD`),
  main(`{ dog { name } } type Dgo { a: Int } query ($x: Dgo) { dog { name } }`),
  minimal(`query ($a: Boolean, $b: Floatt, $c: __Type) { a }`),

  // ---- FragmentsOnCompositeTypesRule ----
  main(
    `{ dog { ... on Boolean { x } ...F ...G } } fragment F on String { x } fragment G on FurColor { x }`,
  ),
  main(`{ dog { ... on ComplexInput { x } } } fragment H on ComplexInput { a }`),
  main(`{ dog { ... on Being { name } ... on CatOrDog { __typename } } }`),

  // ---- VariablesAreInputTypesRule ----
  main(
    `query ($a: Dog, $b: [[CatOrDog!]]!, $c: Pet!, $d: ComplexInput, $e: FurColor, $f: JSON) { dog { name } }`,
  ),

  // ---- ScalarLeafsRule ----
  main(`{ dog { name { x } barks { a b } } }`),
  main(`{ dog human { pets } catOrDog }`),
  main(`{ dog { tags { a } friends } nonNullList { x } }`),
  main(`query { __typename { a } }`),
  main(`mutation { createDog(name: "a") }`),

  // ---- FieldsOnCorrectTypeRule ----
  main(`{ dog { nam meowVolume unknown } }`),
  main(`{ pet { barks meows nickname name } }`),
  main(`{ catOrDog { name barks __typename } }`),
  main(`{ being { barkVolume numEyes homePlanet iq id } }`),
  main(`{ canine { packSize barks } }`),
  main(`{ everything { name barkVolume } }`),
  main(`{ named { iq age } node { name } }`),
  main(`{ human { __schema { a } __type(name: "x") { name } } __schema { queryType { name } } }`),
  main(`{ dogOrHuman { name id } humanOrAlien { name age } }`),
  main(`{ unknownRoot dogg { name } }`),
  main(`mutation { createDgo dog }`),
  main(`subscription { newDgo }`),
  odd(`{ root { a b } u: items { z } }`),
  odd(`{ __schema { queryType { name } } }`),
  odd(`{ items { ... on U { a b c z d } } }`),
  odd(
    `fragment F on U { a } fragment G on U { aa c z } fragment H on HasA { b c } fragment I on HasB { c d } fragment J on Single { id a c x }`,
  ),
  odd(`{ root { __typename root { __typename aaa } } }`),

  // ---- UniqueFragmentNamesRule / KnownFragmentNamesRule ----
  main(
    `{ dog { ...F } } fragment F on Dog { name } fragment F on Dog { barks } fragment F on Dog { age }`,
  ),
  main(
    `{ dog { ...Unknown ...F @onFragmentSpread ... on Dog { ...Other } } } fragment F on Dog { ...Missing }`,
  ),

  // ---- NoUnusedFragmentsRule ----
  main(
    `{ dog { ...A } } fragment A on Dog { ...B } fragment B on Dog { name } fragment C on Dog { ...D } fragment D on Dog { ...C } fragment E on Dog { name }`,
  ),
  main(`fragment Lone on Dog { name }`),
  main(
    `query A { dog { ...F1 } } query B { cat { ...F2 } } fragment F1 on Dog { name } fragment F2 on Cat { name } fragment F3 on Cat { name }`,
  ),

  // ---- PossibleFragmentSpreadsRule ----
  main(
    `{ dog { ... on Cat { meows } ...CatF ... on Pet { name } ... on CatOrDog { __typename } ... on Being { name } ... on HumanOrAlien { __typename } ... on Alien { name } ...AlienF } } fragment CatF on Cat { meows } fragment AlienF on Alien { name }`,
  ),
  main(
    `{ pet { ... on Human { name } ... on HumanOrAlien { __typename } ... on DogOrHuman { __typename } ... on Canine { name } ... on Node { id } ... on Named { id } } }`,
  ),
  main(
    `{ catOrDog { ... on HumanOrAlien { __typename } ... on DogOrHuman { __typename } ... on Human { name } ... on Node { id } ... on Named { id } ... on Canine { name } } }`,
  ),
  main(
    `{ named { ... on Pet { name } ... on Dog { name } ... on Human { name } ... on Cat { name } } node { ... on Named { name } } }`,
  ),
  main(
    `fragment A on Dog { ...B } fragment B on Cat { ...A } fragment C on Human { ...D } fragment D on CatOrDog { __typename }`,
  ),
  main(`{ dog { ...S } } fragment S on String { x }`),

  // ---- NoFragmentCyclesRule ----
  main(`fragment A on Dog { ...A }`),
  main(`{ dog { ...A } } fragment A on Dog { ...B } fragment B on Dog { ...A }`),
  main(
    `fragment A on Dog { ...B ...C } fragment B on Dog { ...C ...A } fragment C on Dog { ...A ...B }`,
  ),
  main(
    `fragment A on Dog { owner { pets { ...B } } } fragment B on Dog { mother { ... on Dog { ...C } } } fragment C on Dog { friends { ...A } }`,
  ),
  main(
    `fragment A on Dog { ...B } fragment B on Dog { ...C } fragment C on Dog { ...D } fragment D on Dog { ...B ...A ...E } fragment E on Dog { ...A }`,
  ),
  main(`fragment A on Dog { ...A ...A } fragment B on Dog { ...Missing ...A }`),
  main(
    `fragment A on Dog { name ... on Dog { ...B } } fragment B on Dog { ...A } fragment A on Dog { ...A }`,
  ),

  // ---- UniqueVariableNamesRule / NoUndefinedVariablesRule / NoUnusedVariablesRule ----
  main(`query ($a: Int, $b: Int, $a: String, $b: Int, $a: Int) { int(arg: $a) }`),
  main(`query Q($a: Int) { int(arg: $b) dog { isAtLocation(x: $a, y: $c) } }`),
  main(
    `query ($a: Int) { int(arg: $b) ...F } fragment F on Query { string(arg: $c) int(arg: $a) }`,
  ),
  main(
    `query A($x: ID) { ...F } query B { ...F } query C($y: ID, $z: ID) { ...F } fragment F on Query { human(id: $x) { name } node(id: $y) { id } }`,
  ),
  main(`query Q($unused: Int, $used: Int, $alsoUnused: [String]) { int(arg: $used) }`),
  main(`query ($unused: Int) { dog { name } }`),
  main(
    `query Q($a: Int) { ...F } fragment F on Query { ...G } fragment G on Query { int(arg: $a) ...F string(arg: $undefinedInCycle) }`,
  ),
  main(
    `query Q($a: Boolean!, $b: Int) { dog @skip(if: $a) @fieldArg(arg: $b) @withInput(input: {requiredField: $c, nested: {requiredField: $d}}, list: [$e, 1]) { name } }`,
  ),
  main(
    `query Q { ...F } query R($v: Int) { ...F int(arg: $v) } fragment F on Query { int(arg: $v) }`,
  ),
  main(`{ int(arg: $x) int2: int(arg: $x) } fragment Unused on Query { string(arg: $y) }`),

  // ---- KnownDirectivesRule ----
  main(
    `query Q @onQuery @onMutation @unknown @everywhere { dog @onField @onQuery @skip(if: true) @everywhere { name @include(if: true) @deprecated } }`,
  ),
  main(`mutation M @onMutation @onQuery @onSubscription { setAge(age: 1) }`),
  main(`subscription S @onSubscription @onMutation { ping }`),
  main(
    `query ($a: Int @onVariableDefinition @onField @everywhere) { int(arg: $a) ...F @onFragmentSpread @onInlineFragment ... @onInlineFragment @onFragmentSpread { __typename } } fragment F on Query @onFragmentDefinition @onFragmentSpread @everywhere { __typename }`,
  ),
  main(`schema @onSchema @onObject { query: Query } extend schema @onSchema @onScalar`),
  main(`scalar S @onScalar @onObject extend scalar S @onScalar @onEnum`),
  main(
    `type T implements I @onObject @onInterface { f(a: Int @onArgumentDefinition @onFieldDefinition): String @onFieldDefinition @onArgumentDefinition } extend type T @onObject @onUnion`,
  ),
  main(
    `interface I @onInterface @onObject { f(a: Int @onArgumentDefinition @onInputFieldDefinition): String @onFieldDefinition @onField } extend interface I @onInterface @onObject`,
  ),
  main(`union U @onUnion @onEnum = A | B extend union U @onUnion @onObject`),
  main(
    `enum E @onEnum @onEnumValue { A @onEnumValue @onEnum B @deprecated } extend enum E @onEnum @onScalar`,
  ),
  main(
    `input I @onInputObject @onObject { a: Int @onInputFieldDefinition @onArgumentDefinition } extend input I @onInputObject { b: Int @onInputFieldDefinition @onArgumentDefinition }`,
  ),
  main(`directive @d(a: Int @onArgumentDefinition @onInputFieldDefinition @deprecated) on FIELD`),
  main(
    `directive @mine(x: Int) repeatable on FIELD | QUERY { dog @mine(x: 1) @mine @mine(y: 2) { name @mine(x: "s") } } query @mine(x: 2) { a: dog { name } }`,
  ),
  main(`directive @onQuery on FIELD query @onQuery { dog @onQuery { name } }`),

  // ---- UniqueDirectivesPerLocationRule ----
  main(
    `{ dog @onField @onField @fieldArg @fieldArg(arg: 1) @rep @rep(x: "a") @unknown @unknown { name } }`,
  ),
  main(
    `query Q @onQuery @onQuery @rep @rep { ...F @onFragmentSpread @onFragmentSpread ... on Query @onInlineFragment @onInlineFragment { dog { name } } } fragment F on Query @onFragmentDefinition @onFragmentDefinition { dog { name } }`,
  ),
  main(`query ($a: Int @onVariableDefinition @onVariableDefinition @rep @rep) { int(arg: $a) }`),
  main(
    `schema @onSchema { query: Query } extend schema @onSchema extend schema @onSchema @onSchema`,
  ),
  main(
    `type T @onObject @onObject { a: Int } extend type T @onObject extend type T @onObject interface T @onObject`,
  ),
  main(
    `directive @dd repeatable on FIELD directive @onField repeatable on FIELD { dog @dd @dd @onField @onField { name } }`,
  ),
  main(`directive @x on DIRECTIVE_DEFINITION directive @y(a: Int @x @x) on FIELD`),
  main(
    `type T { f(a: Int @onArgumentDefinition @onArgumentDefinition): String @onFieldDefinition @onFieldDefinition } enum E { A @onEnumValue @onEnumValue } input I { a: Int @onInputFieldDefinition @onInputFieldDefinition }`,
  ),

  // ---- KnownArgumentNamesRule ----
  main(
    `{ dog { doesKnowCommand(dogCommand: SIT, dogCommnd: SIT, unknown: 1) name(surnam: true, surname: true) } }`,
  ),
  main(
    `{ dog @skip(iff: true, if: false) @include(unless: false, if: true) @fieldArg(arg: 1, ar: 2, oth: "x") @unknown(x: 1) { name } }`,
  ),
  main(
    `{ __typename(a: 1) __type(name: "x", nam: "y") { name(x: 1) } human(id: 1, i: 2) { name } }`,
  ),
  main(`{ unknownField(a: 1) dog { unknown(x: 1) @fieldArg(argg: 1) } }`),
  main(
    `{ dog { ...F @unknown(id: 1) ... @unknown(id: 2) { name } owner { ...H @fieldArg(id: 3) } } } fragment F on Dog { name } fragment H on Human { name }`,
  ),
  main(
    `{ human(id: "1") { pets { ... @unknown(surname: true) { name } } name @unknown(surname: true) } }`,
  ),
  main(
    `directive @dd(a: Int, b: String) on FIELD { dog @dd(a: 1, c: 2, bb: "x") { name } } directive @dd(z: Int) on QUERY`,
  ),
  main(
    `type T { f: String @deprecated(reason: "x", why: "y") } enum E { A @deprecated(reasn: "z") }`,
  ),
  main(`{ complicatedArgs { multipleOpts(opt1: 1, opt3: 2, op: 3, OPT1: 4) } }`),

  // ---- UniqueArgumentNamesRule ----
  main(
    `{ dog { isAtLocation(x: 1, x: 2, y: 3, x: 4, y: 5) @fieldArg(arg: 1, arg: 2) @skip(if: true, if: true) } }`,
  ),
  main(`{ unknown(a: 1, a: 2) dog @unknown(b: 1, b: 2) { name } }`),
  main(`type T { f: String @deprecated(reason: "a", reason: "b") }`),

  // ---- ValuesOfCorrectTypeRule ----
  main(
    `{ complicatedArgs { intArgField(intArg: "3") stringArgField(stringArg: 1) booleanArgField(booleanArg: "true") floatArgField(floatArg: "1.0") idArgField(idArg: 1.5) } }`,
  ),
  main(
    `{ complicatedArgs { intArgField(intArg: 1.0) a: intArgField(intArg: 2147483648) b: intArgField(intArg: -2147483649) c: intArgField(intArg: true) d: intArgField(intArg: FOO) e: intArgField(intArg: null) f: intArgField(intArg: [1]) g: intArgField(intArg: {a: 1}) } }`,
  ),
  main(
    `{ complicatedArgs { stringArgField(stringArg: true) a: stringArgField(stringArg: BAR) b: stringArgField(stringArg: """block""") c: stringArgField(stringArg: ["a"]) d: stringArgField(stringArg: {x: "y"}) e: stringArgField(stringArg: 1e3) } }`,
  ),
  main(
    `{ complicatedArgs { booleanArgField(booleanArg: 1) a: booleanArgField(booleanArg: TRUE) b: booleanArgField(booleanArg: "false") floatArgField(floatArg: true) c: floatArgField(floatArg: 1) d: floatArgField(floatArg: E) idArgField(idArg: true) e: idArgField(idArg: "x") f: idArgField(idArg: 1) g: idArgField(idArg: ID) } }`,
  ),
  main(
    `{ complicatedArgs { enumArgField(enumArg: "BROWN") a: enumArgField(enumArg: brown) b: enumArgField(enumArg: BRWN) c: enumArgField(enumArg: 1) d: enumArgField(enumArg: true) e: enumArgField(enumArg: [BROWN]) f: enumArgField(enumArg: UNKNOWN) g: enumArgField(enumArg: null) h: enumArgField(enumArg: {a: B}) i: colorArgField(color: Red) j: colorArgField(color: "RED") } }`,
  ),
  main(
    `{ complicatedArgs { nonNullIntArgField(nonNullIntArg: null) multipleReqs(req1: null, req2: "x") a: stringListNonNullArgField(stringListNonNullArg: [null, "a", 1]) b: stringListNonNullArgField(stringListNonNullArg: "single") c: stringListNonNullArgField(stringListNonNullArg: null) } }`,
  ),
  main(
    `{ complicatedArgs { listOfLists(arg: [[1, null], [2, "x"], 3, null, [[4]]]) a: listOfLists(arg: null) b: listOfLists(arg: 1) c: listOfLists(arg: [1, [2]]) } }`,
  ),
  main(
    `{ complicatedArgs { stringListArgField(stringListArg: ["a", 1, null, ["b"], {c: 1}]) a: stringListArgField(stringListArg: 1) b: stringListArgField(stringListArg: []) } }`,
  ),
  main(
    `{ complicatedArgs { complexArgField(complexArg: {requiredField: true}) a: complexArgField(complexArg: {}) b: complexArgField(complexArg: {intField: 4}) c: complexArgField(complexArg: {requiredField: true, nonNullField: null}) d: complexArgField(complexArg: {requiredField: "true", intField: "4", unknownField: 1, stringListField: [1], nested: {}, color: GREN}) } }`,
  ),
  main(
    `{ complicatedArgs { complexArgField(complexArg: {requiredField: true, requiredFiel: true, requiredfield: false, nested: {requiredField: true, nested: {x: 1}}}) a: complexArgField(complexArg: "str") b: complexArgField(complexArg: [{requiredField: true}]) c: complexArgField(complexArg: null) d: complexArgField(complexArg: {requiredField: true, requiredField: false, requiredField: 1}) } }`,
  ),
  main(
    `{ complicatedArgs { oneOfArgField(oneOfArg: {a: "x"}) a: oneOfArgField(oneOfArg: {}) b: oneOfArgField(oneOfArg: {a: "x", b: 1}) c: oneOfArgField(oneOfArg: {a: null}) d: oneOfArgField(oneOfArg: {b: "x"}) e: oneOfArgField(oneOfArg: {a: "x", a: "y"}) f: oneOfArgField(oneOfArg: {a: "x", a: null}) g: oneOfArgField(oneOfArg: {a: null, a: "x"}) h: oneOfArgField(oneOfArg: {c: {}}) i: oneOfArgField(oneOfArg: {z: 1}) j: oneOfArgField(oneOfArg: {d: [null]}) } }`,
  ),
  main(
    `query ($a: String, $b: Int!, $c: OneOfInput, $d: String = "x") { complicatedArgs { oneOfArgField(oneOfArg: {a: $a}) x: oneOfArgField(oneOfArg: {b: $b}) y: oneOfArgField(oneOfArg: $c) z: oneOfArgField(oneOfArg: {a: $d}) w: oneOfArgField(oneOfArg: {a: $a, b: $b}) } }`,
  ),
  main(
    `{ deep(input: {list: [[{value: 1}, null, {value: "x"}], null, [{one: {a: "x", b: 1}}]], one: {d: [1, "2"]}}) one(input: {}) two: one(input: null) three: one(input: {c: {requiredField: true}}) }`,
  ),
  main(`{ withDefaults(a: "x", b: null, c: [null], d: {}) }`),
  main(
    `query ($a: Int = "x", $b: [Int!]! = [null], $c: ComplexInput = {intField: 1}, $d: FurColor = BRWN, $e: OneOfInput = {a: "1", b: 2}, $f: Int! = null, $g: Dog = {a: 1}, $h: Unknown = 3) { int(arg: $a) dog { name } }`,
  ),
  main(
    `{ dog @fieldArg(arg: "1") @withInput(input: {intField: 1}, list: ["a", 2], e: PURPLE, one: {}, nn: null) { name } }`,
  ),
  main(
    `{ complicatedArgs { jsonArgField(j: {a: [1, "b", null, {c: true}]}) a: jsonArgField(j: null) b: jsonArgField(j: SOME_ENUM) } }`,
  ),
  main(
    `{ unknownField(arg: "x", b: [1, 2], c: {d: 1}) dog { unknownArg: name(surname: "x", unknown: [1, {a: true}]) } }`,
  ),
  main(
    `type T { f(a: Int = "string", b: ComplexInput = {}, c: [Int] = [1, "x"]): String } directive @d(a: Int = "x") on FIELD`,
  ),
  main(
    `type T @withInput(input: {intField: "x"}, list: [true], e: 1) { f: String @deprecated(reason: 1) }`,
  ),
  main(
    `{ complicatedArgs { floatArgField(floatArg: 1.5e3) a: intArgField(intArg: -0) b: intArgField(intArg: 2147483647) c: intArgField(intArg: -2147483648) d: floatArgField(floatArg: 1e400) e: intArgField(intArg: 1e3) } }`,
  ),
  main(`{ complicatedArgs { deprecatedArg(old: 1, new: "x") } }`),
  odd(`{ root { a } } query ($x: In = {req: A, constructor: 1, b: {req: "B"}}) { root { a } }`),
  odd(
    `query ($x: In = {constructor: null, req: constructor, c: [{req: Z}]}, $y: E = constructor) { root { a } }`,
  ),

  custom(`{ f(s: "x", o: 1, u: true) }`),
  custom(`{ f(s: null, o: null, u: null, l: [null, 1, {a: 1}]) }`),
  custom(`{ f(in: {s: [1], o: {x: $v}, u: ENUM, list: [1, null]}) }`),
  custom(`query ($v: Odd = 3, $w: Strict = "s", $u: Undef! = 1) { f(o: $v, s: $w, u: $u) }`),
  custom(`{ f(in: {u: 1}) a: f(in: {s: "x"}) }`),

  // ---- ProvidedRequiredArgumentsRule ----
  main(
    `{ complicatedArgs { multipleReqs multipleReqs2: multipleReqs(req1: 1) nonNullFieldWithDefault multipleOptAndReq(opt1: 1) nonNullIntArgField } node { id } }`,
  ),
  main(`{ dog @req @req(a: 1) @req(c: [1]) @skip @include { name } }`),
  main(`query @req(b: "x") { dog { name } } mutation @req(a: 1, c: []) { setAge }`),
  main(
    `directive @own(x: Int!, y: [String!]! = [], z: Int!) on FIELD { dog @own { name } __typename @own(x: 1) }`,
  ),
  main(`directive @own(x: Int!, x: String!) on FIELD { dog @own { name } }`),
  main(`type T { f: String @deprecated } scalar S @specifiedBy query { dog @unknown { name } }`),
  main(`{ unknownField(id: 1) { a } dog { unknown } __type { name } }`),

  // ---- VariablesInAllowedPositionRule ----
  main(
    `query ($a: Int, $b: Int!, $c: String, $d: [String], $e: [String!], $f: Boolean) { complicatedArgs { nonNullIntArgField(nonNullIntArg: $a) intArgField(intArg: $b) stringArgField(stringArg: $c) stringListNonNullArgField(stringListNonNullArg: $d) stringListArgField(stringListArg: $e) booleanArgField(booleanArg: $f) a: intArgField(intArg: $c) b: stringListArgField(stringListArg: $c) } }`,
  ),
  main(
    `query ($a: Int = 1, $b: Int = null, $c: Boolean, $d: Boolean = true) { complicatedArgs { nonNullIntArgField(nonNullIntArg: $a) x: nonNullIntArgField(nonNullIntArg: $b) nonNullFieldWithDefault(arg: $b) } dog @skip(if: $c) @include(if: $d) { name } }`,
  ),
  main(
    `query ($a: String, $b: [String], $c: [[Int]], $d: Int!) { complicatedArgs { stringListArgField(stringListArg: [$a]) a: stringListNonNullArgField(stringListNonNullArg: [$a]) listOfLists(arg: [[$d], $c, [$a]]) b: listOfLists(arg: $c) c: listOfLists(arg: [$b]) } }`,
  ),
  main(
    `query ($a: Boolean, $b: ComplexInput, $c: Color) { complicatedArgs { complexArgField(complexArg: {requiredField: $a, nonNullField: $a, booleanField: $a, nested: $b, color: $c}) x: colorArgField(color: $c) } }`,
  ),
  main(
    `query ($a: DogCommand, $b: FurColor) { dog { doesKnowCommand(dogCommand: $b) a: doesKnowCommand(dogCommand: $a) isHouseTrained(atOtherHomes: $a) } }`,
  ),
  main(
    `query ($a: Pet, $b: ID, $c: String) { node(id: $b) { id } human(id: $c) { name } n2: node(id: $c) { id } }`,
  ),
  main(
    `query Q($a: Int) { ...F } query R($a: Int!) { ...F } query S($a: String) { ...F } fragment F on Query { complicatedArgs { nonNullIntArgField(nonNullIntArg: $a) } }`,
  ),
  main(`query ($a: Int, $a: Int!) { complicatedArgs { nonNullIntArgField(nonNullIntArg: $a) } }`),
  main(`query ($a: Int!, $a: Int) { complicatedArgs { nonNullIntArgField(nonNullIntArg: $a) } }`),
  main(
    `query ($a: String, $b: String!, $c: Int) { withDefaults(b: $a, a: $c) w2: withDefaults(b: $b, c: [$c]) }`,
  ),
  main(
    `query ($a: Int, $b: Int!) { dog @withInput(nn: $a, list: [$b, $a]) @req(a: $a, c: [$a, $b]) { name } }`,
  ),
  main(
    `query ($a: Int, $b: [Int], $c: OneOfInput, $d: OneOfInput!) { deep(input: {one: {b: $a}, list: [[{one: {d: $b}}]]}) one(input: $c) o2: one(input: $d) o3: one(input: {c: $e}) }`,
  ),
  main(
    `query ($a: Int @onVariableDefinition, $b: Unknown, $c: Dog) { int(arg: $b) i2: int(arg: $c) dog { name } }`,
  ),
  main(`query ($a: Int) { unknownField(x: $a) dog { unknownArg(y: $a) name(surname: $a) } }`),
  odd(`query ($a: In, $b: [In!], $c: E!) { root { a } }`),

  // ---- OverlappingFieldsCanBeMergedRule ----
  main(`{ dog { name name } }`),
  main(`{ dog { otherName: name otherName: nickname } }`),
  main(`{ dog { name: nickname name } }`),
  main(`{ dog { doesKnowCommand(dogCommand: SIT) doesKnowCommand(dogCommand: HEEL) } }`),
  main(`{ dog { doesKnowCommand doesKnowCommand(dogCommand: HEEL) } }`),
  main(`{ dog { doesKnowCommand(dogCommand: SIT) doesKnowCommand } }`),
  main(`{ dog { doesKnowCommand(dogCommand: SIT) doesKnowCommand(dogCommand: SIT) } }`),
  main(
    `query ($a: DogCommand, $b: DogCommand) { dog { doesKnowCommand(dogCommand: $a) doesKnowCommand(dogCommand: $b) x: doesKnowCommand(dogCommand: $a) x: doesKnowCommand(dogCommand: $a) } }`,
  ),
  main(
    `{ dog { isAtLocation(x: 0, y: 1) isAtLocation(y: 1, x: 0) a: isAtLocation(x: 0) a: isAtLocation(x: 0, y: 1) b: isAtLocation(x: 0, x: 1) b: isAtLocation(x: 1) c: isAtLocation(x: 0, x: 1) c: isAtLocation(x: 0, y: 1) } }`,
  ),
  main(
    `{ complicatedArgs { a: complexArgField(complexArg: {requiredField: true, intField: 1}) a: complexArgField(complexArg: {intField: 1, requiredField: true}) b: complexArgField(complexArg: {requiredField: true}) b: complexArgField(complexArg: {requiredField: false}) c: stringArgField(stringArg: "a") c: stringArgField(stringArg: """a""") d: stringListArgField(stringListArg: ["a", "b"]) d: stringListArgField(stringListArg: ["b", "a"]) e: intArgField(intArg: 1) e: intArgField(intArg: 1) f: floatArgField(floatArg: 1) f: floatArgField(floatArg: 1.0) g: enumArgField(enumArg: BROWN) g: enumArgField(enumArg: BROWN) h: stringArgField(stringArg: null) h: stringArgField(stringArg: null) } }`,
  ),
  main(`{ dog { ...A ...B } } fragment A on Dog { x: name } fragment B on Dog { x: barks }`),
  main(
    `{ dog { x: name ...A } } fragment A on Dog { x: barks ...B } fragment B on Dog { x: nickname }`,
  ),
  main(
    `{ dog { ...A } dog { ...B } } fragment A on Dog { name } fragment B on Dog { name: nickname }`,
  ),
  main(
    `{ f1: dog { ...A ...B } f2: dog { ...B ...A } f3: dog { ...A ...B x: name } } fragment A on Dog { x: name } fragment B on Dog { x: barks }`,
  ),
  main(`{ field: dog { x: name } field: dog { x: nickname } }`),
  main(`{ field: dog { x: name y: barks } field: dog { x: nickname y: name } }`),
  main(`{ field: dog { deepField: owner { x: name } } field: dog { deepField: owner { x: iq } } }`),
  main(
    `{ field: dog { deepField: mother { x: name } deepField: mother { x: barks } } field: dog { deepField: mother { x: name } } }`,
  ),
  main(`{ someBox { ... on IntBox { scalar } ... on StringBox { scalar } } }`),
  main(
    `{ someBox { ... on IntBox { deepBox { scalar } } ... on StringBox { deepBox { scalar } } } }`,
  ),
  main(`{ someBox { ... on IntBox { scalar: unrelatedField } ... on StringBox { scalar } } }`),
  main(`{ someBox { ... on NonNullStringBox1 { scalar } ... on StringBox { scalar } } }`),
  main(`{ someBox { ... on NonNullStringBox1Impl { scalar } ... on StringBox { scalar } } }`),
  main(
    `{ someBox { ... on IntBox { box: listStringBox { scalar } } ... on StringBox { box: stringBox { scalar } } } }`,
  ),
  main(
    `{ someBox { ... on IntBox { box: stringBox { scalar } } ... on StringBox { box: listStringBox { scalar } } } }`,
  ),
  main(
    `{ someBox { ... on IntBox { box: stringBox { val: scalar val: unrelatedField } } ... on StringBox { box: stringBox { val: scalar } } } }`,
  ),
  main(
    `{ someBox { ... on IntBox { box: stringBox { scalar } } ... on StringBox { box: stringBox { scalar } } } }`,
  ),
  main(
    `{ someBox { ... on StringBox { scalar } ... on NonNullStringBox1 { scalar } ... on NonNullStringBox2 { scalar } } }`,
  ),
  main(
    `{ someBox { ... on NonNullStringBox1 { deepBox { ... on StringBox { scalar } } } ... on NonNullStringBox2 { deepBox { ... on IntBox { scalar } } } } }`,
  ),
  main(
    `{ someBox { ... on IntBox { deepBox { ... on IntBox { deepBox { scalar } } } } ... on StringBox { deepBox { ... on StringBox { deepBox { scalar } } } } } }`,
  ),
  main(
    `{ connection { ...edgeID edges { node { id: name } } } } fragment edgeID on Connection { edges { node { id } } }`,
  ),
  main(`{ connection { edges { node { id } } } connection { edges { node { id: name } } } }`),
  main(`{ dog { name } dog: cat { name } }`),
  main(`{ a: dog { name } a: dog { name: barks } a: cat { name } }`),
  main(`{ dog { unknown unknown } dog { u: unknownA u: unknownB } }`),
  main(
    `{ catOrDog { ... on Dog { name: nickname } ... on Cat { name } } pet { ... on Dog { name: nickname } ... on Cat { name } } pet { ... on Dog { x: barks } x: name } }`,
  ),
  main(
    `{ pet { ... on Dog { color } ... on Cat { color } } p2: pet { color: name ... on Cat { color } } }`,
  ),
  main(`{ dog { ...F } dog { ...F } } fragment F on Dog { name x: nickname x: barks }`),
  main(
    `{ dog { ...F ...F } } fragment F on Dog { x: name ...G } fragment G on Dog { x: nickname }`,
  ),
  main(
    `{ ...A ...B } fragment A on Query { ...B dog { name } } fragment B on Query { ...A dog { name: barks } }`,
  ),
  main(`{ dog { ...A } } fragment A on Dog { ...A x: name x: nickname }`),
  main(`{ dog { ...Unknown ...F } } fragment F on Dog { name ...Unknown2 }`),
  main(
    `{ dog { ...A ...B } } fragment A on Dog { owner { x: name } } fragment B on Dog { owner { x: iq } } fragment C on Dog { owner { ...D } } fragment D on Human { x: age }`,
  ),
  main(
    `{ human { pets { ... on Dog { owner { name } } ... on Cat { owner { name: iq } } } relatives { name iq: name } } }`,
  ),
  main(`{ __typename __typename t: __typename t: name }`),
  main(
    `{ dog { __typename x: __typename x: name } pet { __typename ... on Dog { __typename } ... on Cat { t: __typename } t: name } }`,
  ),
  main(`{ __schema { types { name } } __schema { types { name: kind } } }`),
  main(
    `{ dog { name(surname: true) name(surname: false) a: name(surname: true) a: name(surname: true) b: name b: name(surname: false) } }`,
  ),
  main(
    `query ($v: Boolean) { dog { name(surname: $v) name(surname: true) a: name(surname: $v) a: name(surname: $v) } }`,
  ),
  main(`{ ... { dog { name } } ... { dog { name: barks } } }`),
  main(`{ ... on Query { dog { name } } dog { name: nickname } }`),
  main(`{ dog { ... { name } ... { name: nickname } } }`),
  main(`{ x: int x: string y: list y: nonNullList z: json z: date }`),
  main(`{ x: dog { name } x: string }`),
  main(`{ x: someBox { ... on IntBox { scalar } } x: someBox { ... on StringBox { scalar } } }`),
  main(`{ someBox { ... on IntBox { x: scalar } ... on IntBox { x: unrelatedField } } }`),
  main(`{ dog { ... on Dog { x: name } ... on Cat { x: meows } } }`),
  main(`{ dog { x: name ... on Pet { x: nickname } } }`),
  main(
    `mutation { a: setAge(age: 1) a: setAge(age: 2) b: setAge(age: 1) b: setAge(age: 1) } subscription { ping ping }`,
  ),
  main(`{ dog { ...A } cat { ...A } } fragment A on Pet { x: name x: age }`),
  main(
    `{ dog { ...A ...A2 } } fragment A on Dog { ...B ...C } fragment A2 on Dog { ...C ...B } fragment B on Dog { x: name } fragment C on Dog { x: barks }`,
  ),
  main(
    `{ catOrDog { ...A ...B } } fragment A on Cat { x: meows ...C } fragment B on Dog { x: barks ...C } fragment C on Pet { x: name }`,
  ),
  main(
    `{ catOrDog { ...A x: __typename } } fragment A on CatOrDog { ... on Cat { x: meows } ... on Dog { x: barks } }`,
  ),

  // ---- UniqueInputFieldNamesRule ----
  main(
    `{ complicatedArgs { complexArgField(complexArg: {requiredField: true, requiredField: false, intField: 1, intField: 2, nested: {requiredField: true, requiredField: true}, requiredField: true}) } }`,
  ),
  main(
    `{ unknown(a: {x: 1, x: 2, y: {x: 1, x: 2}}) dog @withInput(input: {requiredField: true, requiredField: true}) { name } }`,
  ),
  main(
    `query ($a: ComplexInput = {requiredField: true, requiredField: false}) { complicatedArgs { complexArgField(complexArg: $a) } }`,
  ),
  main(`type T { f(a: ComplexInput = {intField: 1, intField: 2}): String }`),

  // ---- MaxIntrospectionDepthRule ----
  main(`{ __schema { types { fields { type { fields { type { fields { name } } } } } } } }`),
  main(`{ __schema { types { fields { type { interfaces { name } } } } } }`),
  main(`{ __type(name: "Dog") { fields { type { fields { type { name } } } } } }`),
  main(`{ __type(name: "Dog") { interfaces { possibleTypes { inputFields { name } } } } }`),
  main(
    `{ __schema { types { ...F } } } fragment F on __Type { fields { type { ...G } } } fragment G on __Type { fields { name } }`,
  ),
  main(`{ __schema { types { ...F } } } fragment F on __Type { fields { type { ...F } } }`),
  main(
    `{ __schema { types { ... on __Type { fields { type { ... on __Type { fields { name } } } } } } } }`,
  ),
  main(
    `{ __schema { types { ...Missing } } __type(name: "x") { ...F } } fragment F on __Type { name }`,
  ),
  main(
    `{ a: __schema { types { fields { type { fields { type { name } } } } } } b: __schema { types { fields { type { fields { type { name } } } } } } }`,
  ),
  main(
    `{ __schema { types { ...A ...B } } } fragment A on __Type { fields { type { name } } } fragment B on __Type { ...A interfaces { ...A } }`,
  ),
  main(`{ __schema { queryType { fields { type { fields { type { fields { name } } } } } } } }`),
  main(`{ dog { fields { fields { fields { name } } } } }`),
  main(
    `{ __schema { types { ...F } } t: __type(name: "Dog") { fields { type { ...F } } } } fragment F on __Type { fields { name } }`,
  ),
  main(
    `{ t: __type(name: "Dog") { fields { type { ...F } } } __schema { types { ...F } } } fragment F on __Type { fields { name } }`,
  ),
  main(
    `{ __schema { types { inputFields { type { inputFields { type { inputFields { type { name } } } } } } } } }`,
  ),
  main(
    `query { __type(name: "x") { ...F } } fragment F on __Type { ofType { ...G } } fragment G on __Type { fields { type { fields { type { possibleTypes { name } } } } } }`,
  ),
  main(
    `{ ...Q } fragment Q on Query { __schema { types { fields { type { fields { type { fields { name } } } } } } } }`,
  ),

  // ---- combinations, ordering, error limits ----
  main(
    `query Q($v: Int, $v: Int) @onMutation { dog(x: $u) @skip @onQuery { name { y } unknown(arg: "x") ...F ... on Cat { meows } } } fragment F on Dog { ...F barks: name barks }`,
  ),
  main(`{ ${Array.from({ length: 120 }, (_, i) => `f${i}: unknown${i}`).join(" ")} }`),
  main(`{ ${Array.from({ length: 60 }, (_, i) => `x: name${i % 3}(a: ${i})`).join(" ")} }`),
  main(
    `{ dog { ${Array.from({ length: 50 }, (_, i) => `n: name(surname: ${i % 2 === 0}) n: nickname`).join(" ")} } }`,
  ),
  main(
    `query (${Array.from({ length: 101 }, (_, i) => `$v${i}: Int`).join(", ")}) { dog { name } }`,
  ),
  main(
    `{ complicatedArgs { ${Array.from({ length: 34 }, (_, i) => `a${i}: multipleReqs(req1: "x", req2: "y")`).join(" ")} } }`,
  ),
]

// overlapping fields over long chains (the conflict messages' abbreviation and node limits)
{
  const names = Array.from({ length: 40 }, (_, i) => `a${"long".repeat(10)}${i}`)
  CASES.push(
    main(
      `{ dog { ${names.map((n) => `${n}: name`).join(" ")} } dog { ${names.map((n) => `${n}: nickname`).join(" ")} } }`,
    ),
  )
  const deep = (depth, leaf) => (depth === 0 ? leaf : `mother { ${deep(depth - 1, leaf)} }`)
  CASES.push(main(`{ dog { ${deep(25, "x: name")} } dog { ${deep(25, "x: barks")} } }`))
  const wide = Array.from({ length: 30 }, (_, i) => `f${i}: name`).join(" ")
  const wide2 = Array.from({ length: 30 }, (_, i) => `f${i}: barks`).join(" ")
  CASES.push(main(`{ dog { mother { ${wide} } } dog { mother { ${wide2} } } }`))
  const longAlias = "z".repeat(1100)
  CASES.push(main(`{ dog { ${longAlias}: name ${longAlias}: nickname } }`))
  CASES.push(main(`{ dog { ${longAlias}: name } dog { ${longAlias}: nickname } }`))
}

// fragment work: many fragments spreading each other (the work budget)
{
  const n = 300
  const frags = Array.from(
    { length: n },
    (_, i) =>
      `fragment F${i} on Query { ${Array.from({ length: 12 }, (_, j) => `...F${(i + j + 1) % n}`).join(" ")} int(arg: $v${i % 7}) }`,
  ).join("\n")
  CASES.push(main(`query A($v0: Int) { ...F0 } query B { ...F1 } ${frags}`))
  const subFrags = Array.from(
    { length: 200 },
    (_, i) => `fragment S${i} on Subscription { ...S${(i + 1) % 200} ...S${(i + 7) % 200} ping }`,
  ).join("\n")
  CASES.push(main(`subscription { ...S0 } ${subFrags}`))
}

// overlapping fields: the complexity budget
{
  const frags = Array.from(
    { length: 60 },
    (_, i) =>
      `fragment G${i} on Dog { ${Array.from({ length: 30 }, (_, j) => `f${j}: name(surname: ${(i + j) % 2 === 0})`).join(" ")} }`,
  ).join("\n")
  CASES.push(
    main(`{ dog { ${Array.from({ length: 60 }, (_, i) => `...G${i}`).join(" ")} } } ${frags}`),
  )
  const sel = Array.from({ length: 400 }, (_, i) => `f${i % 2}: name`).join(" ")
  CASES.push(main(`{ dog { ${sel} } }`))
}
