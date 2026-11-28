// Parity of src/hash.mjs (crates/lg-hash .wasm) with the real TS implementation (built dist):
//   node bench/hash-parity.mjs [--count 1000000]
// createNodeId (single + batch) and uuidv5 vs utils/create-node-id.ts, partitionHash (single +
// batch) vs utils/partition-hash.ts, murmurhash vs utils/murmurhash.ts (the static/page query
// texts of examples/benchmark-api/src, extracted by query/extract.ts, plus random strings),
// hashString vs build/incremental.ts. Inputs: API-shaped names/strings (bench/lib.mjs apiPosts)
// and random ASCII / BMP / astral / lone-surrogate / empty / long (> 4 KB) strings.
import fs from "node:fs"
import path from "node:path"
import { lg, opt, apiPosts } from "./lib.mjs"
import { Hasher } from "../src/hash.mjs"

const COUNT = Number(opt("--count", 1_000_000))
const { createNodeId, uuidv5 } = await import(lg("node/utils/create-node-id.js"))
const { partitionHash } = await import(lg("node/utils/partition-hash.js"))
const { murmurhash } = await import(lg("node/utils/murmurhash.js"))
const { hashString } = await import(lg("node/build/incremental.js"))
const { extractFromSource } = await import(lg("node/query/extract.js"))

const h = new Hasher()
const hm = new Hasher({ memo: true })

let seed = 0x2545f491
const rand = () => {
  seed ^= seed << 13
  seed ^= seed >>> 17
  seed ^= seed << 5
  return (seed >>> 0) / 4294967296
}
const int = (n) => Math.floor(rand() * n)
const ALPHA = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_/ .:"
function randomString() {
  // (1 in 100 is long: > 4 KB, beyond the TS shared 4 KB hash buffer)
  const kind = int(100)
  const len = kind === 99 ? 4097 + int(6000) : int(kind < 50 ? 40 : 200)
  const codes = []
  for (let i = 0; i < len; i++) {
    const r = rand()
    if (kind < 40 || r < 0.6) codes.push(ALPHA.charCodeAt(int(ALPHA.length)))
    else if (r < 0.75) codes.push(0x80 + int(0x780)) // 2-byte utf8
    else if (r < 0.85) codes.push(0x800 + int(0xd000)) // BMP (3-byte; includes lone surrogates)
    else if (r < 0.93) {
      const cp = 0x10000 + int(0xfffff) // astral: a surrogate pair
      codes.push(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff))
    } else codes.push(0xd800 + int(0x800)) // lone surrogate (utf8: U+FFFD)
  }
  return String.fromCharCode.apply(null, codes)
}

const NAMESPACES = [
  "",
  "gatsby-source-api",
  "plugin-x",
  "default-site-plugin",
  "Post",
  "ünï©ødé 😀",
  "x".repeat(300),
]
const failures = []
let checks = 0
function eq(what, got, want, input) {
  checks++
  if (got !== want && failures.length < 20)
    failures.push({ what, got, want, input: String(input).slice(0, 80) })
}

// API-shaped names (what benchmark-api's gatsby-node.mjs hashes) and random names
const names = []
for await (const post of apiPosts(Math.min(20000, COUNT >> 2))) {
  names.push(`Post-${post.id}`, `Author-${post.id % 200}`, `Category-${post.id % 30}`)
}
names.push("", "BenchmarkApiSync")
while (names.length < COUNT) names.push(randomString())

console.time("createNodeId")
for (let i = 0; i < names.length; i++) {
  const ns = i % 4 === 0 ? NAMESPACES[int(NAMESPACES.length)] : ""
  eq(
    "createNodeId",
    h.createNodeId(names[i], ns),
    createNodeId(names[i], ns),
    `${names[i]} @ ${ns}`,
  )
  if (i % 5 === 0)
    eq("createNodeId memo", hm.createNodeId(names[i], ns), createNodeId(names[i], ns), names[i])
}
for (const id of [0, 1, 42, -7, 3.5, 1e21])
  eq("createNodeId number", h.createNodeId(id), createNodeId(id), id)
for (const bad of [null, undefined, {}]) {
  let a, b
  try {
    h.createNodeId(bad)
  } catch (e) {
    a = e.message
  }
  try {
    createNodeId(bad)
  } catch (e) {
    b = e.message
  }
  eq("createNodeId throws", a, b, bad)
}
console.timeEnd("createNodeId")

console.time("createNodeIds batch")
for (const ns of NAMESPACES) {
  const slice = names.slice(0, 50_000)
  const got = h.createNodeIds(slice, ns)
  for (let i = 0; i < slice.length; i++)
    eq("createNodeIds", got[i], createNodeId(slice[i], ns), slice[i])
}
console.timeEnd("createNodeIds batch")

const UUID_NS = ["6ba7b810-9dad-11d1-80b4-00c04fd430c8", "638f7a53-c567-4eca-8fc1-b23efb1cfb2b"]
for (let i = 0; i < 100_000; i++) {
  const ns = UUID_NS[i & 1]
  eq("uuidv5", h.uuidv5(names[i], ns), uuidv5(names[i], ns), names[i])
}

console.time("partitionHash")
for (let i = 0; i < names.length; i++) {
  const s = names[i]
  eq("partitionHash", h.partitionHash(s), partitionHash(s), s)
  if (i % 10 === 0) {
    const t = names[(i * 7) % names.length]
    eq("partitionHash 2", h.partitionHash(s, t), partitionHash(s, t), `${s}|${t}`)
    eq("partitionHash 3", h.partitionHash(s, "", t), partitionHash(s, "", t), `${s}||${t}`)
  }
}
eq("partitionHash 0 parts", h.partitionHash(), partitionHash(), "()")
const batch = h.partitionHashes(names.slice(0, 200_000))
for (let i = 0; i < batch.length; i++)
  eq("partitionHashes", batch[i], partitionHash(names[i]), names[i])
console.timeEnd("partitionHash")

console.time("murmurhash")
const srcDir = path.join(import.meta.dirname, "../../../examples/benchmark-api/src")
const queryTexts = []
for (const file of fs.readdirSync(srcDir, { recursive: true })) {
  const full = path.join(srcDir, file)
  if (!/\.(js|jsx|ts|tsx)$/.test(full)) continue
  for (const tag of extractFromSource(full, fs.readFileSync(full, "utf8")).tags ?? []) {
    queryTexts.push(tag.text)
    eq("murmurhash query", String(h.murmurhash(tag.text, 0)), tag.hash, tag.text)
  }
}
for (let i = 0; i < 300_000; i++) {
  const s = names[i]
  const sd = i % 3 === 0 ? 0 : int(2 ** 32)
  eq("murmurhash", h.murmurhash(s, sd), murmurhash(s, sd), s)
}
console.timeEnd("murmurhash")

console.time("hashString")
for (let i = 0; i < 200_000; i++)
  eq("hashString", h.hashString(names[i]), hashString(names[i]), names[i])
let p = 0
for await (const post of apiPosts(5000)) {
  const s = JSON.stringify(post)
  eq("hashString post", h.hashString(s), hashString(s), post.slug)
  if (p++ < 100)
    eq("hashString big", h.hashString(s.repeat(30)), hashString(s.repeat(30)), post.slug)
}
console.timeEnd("hashString")

// ---- review additions: batch over random/unicode/long names, inputs beyond the 1 MiB scratch
// (the lg_alloc paths), view refresh after memory growth, memo across namespaces, odd types ----
console.time("edge cases")
{
  // batch over the random part of `names` (the first 50k above are API-shaped only)
  const tail = names.slice(-60_000)
  for (const ns of ["", "gatsby-source-api", "ünï©ødé 😀"]) {
    const got = h.createNodeIds(tail, ns)
    for (let i = 0; i < tail.length; i++)
      eq("createNodeIds random", got[i], createNodeId(tail[i], ns), tail[i])
  }
  // batch with numbers, empty strings and one name bigger than the scratch region
  const huge = "é".repeat(400_000) + "😀".repeat(100_000) // > 1 MiB utf8, > 1 MiB/3 units
  const mixed = [0, 1, 3.5, "", huge, "Post-1", "", huge.slice(0, 349_525), "x"]
  for (const ns of ["", "p"]) {
    const got = h.createNodeIds(mixed, ns)
    for (let i = 0; i < mixed.length; i++)
      eq("createNodeIds mixed", got[i], createNodeId(mixed[i], ns), mixed[i])
  }
  let a, b
  try {
    h.createNodeIds([undefined])
  } catch (e) {
    a = e.message
  }
  try {
    createNodeId(undefined)
  } catch (e) {
    b = e.message
  }
  eq("createNodeIds throws", a, b, "undefined")
  // the lg_alloc (> scratch) paths of every single-call function
  const bigAscii = "a".repeat((1 << 20) + 17)
  const bigU16 =
    String.fromCharCode(0xd800) + "\u{1F600}".repeat(300_000) + String.fromCharCode(0xdfff)
  for (const s of [huge, bigAscii, bigU16]) {
    eq("createNodeId huge", h.createNodeId(s, "ns"), createNodeId(s, "ns"), s.length)
    eq("createNodeId huge ''", h.createNodeId(s), createNodeId(s), s.length)
    eq("createNodeId huge ns", h.createNodeId("x", s), createNodeId("x", s), s.length)
    eq("uuidv5 huge", h.uuidv5(s, UUID_NS[0]), uuidv5(s, UUID_NS[0]), s.length)
    eq("partitionHash huge", h.partitionHash(s), partitionHash(s), s.length)
    eq("partitionHash huge 2", h.partitionHash(s, s), partitionHash(s, s), s.length)
    eq(
      "partitionHashes huge",
      h.partitionHashes(["a", s, "b"]).join(),
      [partitionHash("a"), partitionHash(s), partitionHash("b")].join(),
      s.length,
    )
    eq("murmurhash huge", h.murmurhash(s, 7), murmurhash(s, 7), s.length)
    eq("hashString huge", h.hashString(s), hashString(s), s.length)
    eq(
      "xxh3 huge str/bytes",
      h.xxh3_64Hex(s),
      h.xxh3_64Bytes(Buffer.from(s)).toString(16).padStart(16, "0"),
      s.length,
    )
    eq("xxh3_128 huge str/bytes", h.xxh3_128Hex(s), h.xxh3_128BytesHex(Buffer.from(s)), s.length)
  }
  // memory growth between calls (another user of the instance allocates): views must refresh
  const grow = h.x.lg_alloc(64 << 20)
  for (let i = 0; i < 1000; i++) {
    const s = names[names.length - 1 - i]
    eq("after grow createNodeId", h.createNodeId(s, "g"), createNodeId(s, "g"), s)
    eq("after grow partitionHash", h.partitionHash(s), partitionHash(s), s)
    eq("after grow murmurhash", h.murmurhash(s, 1), murmurhash(s, 1), s)
  }
  eq(
    "after grow batch",
    h.createNodeIds(names.slice(0, 3000), "g").join(),
    names
      .slice(0, 3000)
      .map((s) => createNodeId(s, "g"))
      .join(),
    "batch",
  )
  h.x.lg_free(grow, 64 << 20)
  // the memo must be per namespace, and a number id shares the memo entry of its string
  const hm2 = new Hasher({ memo: true })
  for (const ns of ["", "a", "b", ""])
    for (const id of ["Post-1", 1, "1", "", "Post-1"])
      eq("memo ns", hm2.createNodeId(id, ns), createNodeId(id, ns), `${id}@${ns}`)
  // namespace defaults / odd types (TS: undefined -> ""; non-strings throw)
  eq(
    "ns undefined",
    h.createNodeId("Post-1", undefined),
    createNodeId("Post-1", undefined),
    "undefined ns",
  )
  for (const badNs of [null, 5, {}]) {
    let x = "no throw",
      y = "no throw"
    try {
      x = h.createNodeId("Post-1", badNs)
    } catch {
      x = "throws"
    }
    try {
      y = createNodeId("Post-1", badNs)
    } catch {
      y = "throws"
    }
    eq("ns odd type", x, y, String(badNs))
  }
  // uuidv5 with an invalid namespace UUID
  let u1, u2
  try {
    h.uuidv5("x", "not-a-uuid")
  } catch (e) {
    u1 = e.message
  }
  try {
    uuidv5("x", "not-a-uuid")
  } catch (e) {
    u2 = e.message
  }
  eq("uuidv5 invalid ns", u1, u2, "not-a-uuid")
}
console.timeEnd("edge cases")

// (xxh3 has no TS counterpart: tests/parity.rs checks it against xxhash-rust; here only the
// shim's canonical hex of known vectors)
eq("xxh3_64 ''", h.xxh3_64Hex(""), "2d06800538d394c2", "")
eq("xxh3_128 ''", h.xxh3_128Hex(""), "99aa06d3014798d86001c324468d497f", "")

console.log(
  `hash parity: ${checks} checks, ${failures.length} failures (${queryTexts.length} benchmark-api query texts), ` +
    `wasm bytes in use ${h.bytesInUse()} committed ${h.bytesCommitted()}`,
)
if (failures.length) {
  console.log(failures)
  process.exit(1)
}
