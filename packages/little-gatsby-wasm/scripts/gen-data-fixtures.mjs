#!/usr/bin/env node
// Writes the fixtures of crates/lg-data's Rust tests (crates/lg-data/tests/fixtures/):
//
// - values.json: node values encoded by msgpackr with the logfile store's NODE_CODEC options and
//   stored shared structures (more than 32 of them: two-byte record ids; inline record definitions;
//   every int width, fixint against 0x40, floats, -0, NaN, undefined, Dates in all four forms,
//   Sets, Maps, BigInts, references, bin, unicode, control characters, U+2028, emoji, lone
//   surrogates, array-index and __proto__ keys; str32 is tested in Rust). Each case: the hex of a node record `{ v: value }`
//   and the canonical JSON of what msgpackr decodes (see `canonical` below), which the Rust decoder
//   must reproduce from its own encoding.
// - site/: a small benchmark-api-like store (data file, type addresses, structures, the lgd_init
//   config), the plan IRs and every page's expected result from little-gatsby's runGraphQL – written
//   by test/data-smoke.mjs --posts 40 --write-fixture.
//
//   node scripts/gen-data-fixtures.mjs
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"

const require = createRequire(path.join(import.meta.dirname, "../../little-gatsby/package.json"))
const { Packr } = require("msgpackr")
const out = path.join(import.meta.dirname, "../../../crates/lg-data/tests/fixtures")
fs.mkdirSync(out, { recursive: true })

// the store's codec: NODE_CODEC with stored structures (datastore/codec.ts)
let shared = []
const opts = {
  structuredClone: true,
  maxSharedStructures: 8160,
  copyBuffers: true,
  getStructures: () => [...shared],
  saveStructures: (s) => {
    shared = s.slice(0, 8160)
    return true
  },
}
const codec = new Packr(opts)
// (more than 32 shared structures: later records use two-byte ids)
for (let i = 0; i < 40; i++) codec.pack({ [`warm${i}`]: i })
// a codec that defines structures inline (d5 72) for keys starting with "own"
const inline = new Packr({
  ...opts,
  shouldShareStructure: (keys) => !keys.some((k) => k.startsWith("own")),
})

/** what the Rust test prints for its decoded value: JSON with markers for non-JSON values */
function canonical(v) {
  if (v === undefined) return { $undef: true }
  if (v === null || typeof v === "string" || typeof v === "boolean") return v
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { $num: "NaN" }
    if (!Number.isFinite(v)) return { $num: v > 0 ? "Infinity" : "-Infinity" }
    if (Object.is(v, -0)) return { $num: "-0" }
    return v
  }
  if (v instanceof Date)
    return Number.isNaN(v.getTime()) ? { $unrend: true } : { $date: v.getTime() }
  if (Array.isArray(v)) return v.map(canonical)
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const o = {}
    for (const k of Object.keys(v)) o[k] = canonical(v[k])
    return o
  }
  return { $unrend: true }
}

const cases = {
  ints: [
    0,
    1,
    31,
    32,
    63,
    64,
    127,
    128,
    255,
    256,
    65535,
    65536,
    2 ** 31 - 1,
    2 ** 31,
    2 ** 32 - 1,
    2 ** 32,
    -1,
    -32,
    -33,
    -128,
    -129,
    -32768,
    -32769,
    -(2 ** 31),
    -(2 ** 31) - 1,
    2 ** 53,
    -(2 ** 53),
  ],
  floats: [
    1.5,
    -0.25,
    1e21,
    1e-7,
    0.1 + 0.2,
    -0,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_VALUE,
    Number.MIN_VALUE,
  ],
  undef: [undefined, null, true, false],
  dates: [
    new Date(0),
    new Date(1000),
    new Date(1500),
    new Date(Date.UTC(2015, 0, 1)),
    new Date(-1),
    new Date(-62198755200000),
    new Date(253402300800000),
    new Date(8.64e15),
    new Date("invalid"),
  ],
  strings: [
    "",
    "a",
    "é",
    "😀",
    "  ",
    "\u0000\u0001\u001f\u007f",
    'q"b\\s/',
    "\ud83d",
    "x\udc00y",
    "s".repeat(31),
    "s".repeat(32),
    "s".repeat(255),
    "s".repeat(256),
  ],
  nested: { a: { b: { c: [1, { d: 2 }] } }, e: [] },
  indexKeys: { b: 1, 2: "two", a: 3, 1: "one", 10: "ten", "01": "zero-one" },
  proto: JSON.parse('{"__proto__": 1, "x": 2}'),
  unrend: [
    new Set([1]),
    new Map([["a", 1]]),
    12n,
    /re/g,
    new Error("e"),
    new Uint8Array([1, 2]),
    Buffer.from([3]),
  ],
  sameObject: (() => {
    const o = { shared: 1 }
    return [o, o]
  })(),
  many: Array.from({ length: 40 }, (_, i) => ({ [`m${i}`]: i, n: i })),
}
const items = []
for (const [name, value] of Object.entries(cases)) {
  const values =
    Array.isArray(value) && name !== "nested" && name !== "sameObject" && name !== "many"
      ? value
      : [value]
  values.forEach((v, i) => {
    const bytes = codec.pack({ v })
    const decoded = codec.unpack(bytes)
    items.push({
      name: `${name}[${i}]`,
      hex: Buffer.from(bytes).toString("hex"),
      expect: JSON.stringify(canonical(decoded.v)),
    })
  })
}
{
  // a cycle: the pointer back to its own target is unrenderable
  const c = { a: 1 }
  c.self = c
  const bytes = codec.pack({ v: c })
  items.push({
    name: "cycle",
    hex: Buffer.from(bytes).toString("hex"),
    expect: '{"a":1,"self":{"$unrend":true}}',
  })
}
// (the inline-definition codec last: it extends the shared list the other codec caches)
{
  const v = [
    { own1: 1, own2: { q: 2 } },
    { own1: 3, own2: { q: 4 } },
  ]
  const bytes = inline.pack({ v })
  if (!Buffer.from(bytes).includes(Buffer.from([0xd5, 0x72])))
    throw new Error("no inline record definition")
  items.push({
    name: "inline",
    hex: Buffer.from(bytes).toString("hex"),
    expect: JSON.stringify(canonical(new Packr(opts).unpack(bytes).v)),
  })
}
// (a node that is not a record: a decode error)
items.push({ name: "notRecord", hex: "92c0c0", expect: null })
fs.writeFileSync(
  path.join(out, "values.json"),
  JSON.stringify({ structures: shared, cases: items }, null, 1),
)
console.log(`values.json: ${items.length} cases, ${shared.length} structures`)

execFileSync(
  process.execPath,
  [
    path.join(import.meta.dirname, "../test/data-smoke.mjs"),
    "--posts",
    "40",
    "--write-fixture",
    path.join(out, "site"),
  ],
  { stdio: "inherit" },
)
