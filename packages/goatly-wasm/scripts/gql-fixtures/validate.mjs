// Writes the validation fixtures of the Rust front end (crate/src/gql/fixtures/validate/):
// schemas (their IR, ir.mjs) and documents with graphql-js' `validate` result for each:
//
//   e: the errors of validate(schema, doc, specifiedRules without NoUnusedFragmentsRule)
//      (goatly's rules) – [message, [[start, end] of each node]]
//   a: the errors with every specified rule, when they differ
//   t: what validate threw, instead of `e` (a GraphQLError: [message, nodes])
//
//   node scripts/gql-fixtures/validate.mjs [--random N] [--seed S]
//
// With VALIDATE_AST=<file>, also writes graphql-js' AST of each document (locations as
// [start, end]) to that file, for tests that run without the Rust parser.
import { createRequire } from "node:module"
import { mkdirSync, writeFileSync } from "node:fs"
import { irOf } from "./ir.mjs"
import { buildSchemas } from "./validate-schemas.mjs"
import { CASES } from "./validate-cases.mjs"
import { mulberry32, randomDocument } from "./validate-random.mjs"

const require = createRequire(new URL("../../../goatly/package.json", import.meta.url))
const g = require("graphql")

const argv = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 ? Number(argv[i + 1]) : dflt
}
const RANDOM = opt("--random", 2000)
const SEED = opt("--seed", 20261202)

const schemas = buildSchemas()
const goatlyRules = g.specifiedRules.filter((r) => r !== g.NoUnusedFragmentsRule)

const errs = (errors) =>
  errors.map((e) => [e.message, (e.nodes ?? []).map((n) => [n.loc.start, n.loc.end])])

function run(schemaName, query) {
  let doc
  try {
    doc = g.parse(query)
  } catch {
    return undefined
  }
  const schema = schemas[schemaName]
  const out = { s: schemaName, q: query }
  try {
    out.e = errs(g.validate(schema, doc, goatlyRules))
  } catch (e) {
    if (!(e instanceof g.GraphQLError)) throw e
    out.t = errs([e])[0]
  }
  try {
    const all = errs(g.validate(schema, doc))
    if (JSON.stringify(all) !== JSON.stringify(out.e)) out.a = all
  } catch (e) {
    if (!(e instanceof g.GraphQLError)) throw e
    if (!out.t) out.a = [["THROWN", []]]
  }
  return { out, doc }
}

const cases = []
const docs = []
const add = (schemaName, query) => {
  const r = run(schemaName, query)
  if (!r) return false
  cases.push(r.out)
  docs.push(r.doc)
  return true
}

let unparsable = 0
for (const [s, q] of CASES) if (!add(s, q)) unparsable++
if (unparsable) console.warn(`${unparsable} hand-written documents don't parse`)

const random = mulberry32(SEED)
const names = Object.keys(schemas)
let made = 0
let tries = 0
while (made < RANDOM && tries < RANDOM * 5) {
  tries++
  const s = random() < 0.75 ? "main" : names[Math.floor(random() * names.length)]
  if (add(s, randomDocument(schemas[s], random))) made++
}

const dir = new URL("../../crate/src/gql/fixtures/validate/", import.meta.url)
mkdirSync(dir, { recursive: true })
const ir = Object.fromEntries(Object.entries(schemas).map(([k, s]) => [k, irOf(s)]))
writeFileSync(new URL("schemas.json", dir), JSON.stringify(ir))
writeFileSync(
  new URL("cases.json", dir),
  "[\n" + cases.map((c) => JSON.stringify(c)).join(",\n") + "\n]\n",
)

if (process.env.VALIDATE_AST) {
  const strip = (n) => {
    if (Array.isArray(n)) return n.map(strip)
    if (n && typeof n === "object") {
      const o = {}
      for (const [k, v] of Object.entries(n)) {
        if (k === "loc") o.loc = [v.start, v.end]
        else if (v !== undefined) o[k] = strip(v)
      }
      return o
    }
    return n
  }
  writeFileSync(
    process.env.VALIDATE_AST,
    "[\n" + docs.map((d) => JSON.stringify(strip(d))).join(",\n") + "\n]\n",
  )
}

const withErrors = cases.filter((c) => c.t || c.e.length).length
console.log(
  `${cases.length} cases (${CASES.length - unparsable} hand-written, ${made} random), ${withErrors} with errors`,
)
