// Microbenchmark of crates/lg-hash (src/hash.mjs) against the real TS implementation (built dist):
//   node --expose-gc bench/hash.mjs [--n 100000,200000,400000] [--runs 3]
//
// Per scale (pages of the API small profile; posts = postsFor(pages)):
// - createNodeId, small profile: 1 call per post (`Post-${id}`, as examples/benchmark-api/
//   gatsby-node.mjs does); TS createNodeId vs WASM single call vs WASM batch (1,000 per crossing).
// - createNodeId, large-profile reference pattern: ~10 calls per post (the post, its author of
//   200, its 1-2 categories of 30, its <= 6 related posts; generate.mjs largeFields), with and
//   without a JS memo (the same Map memo on both sides).
// - partitionHash of node ids (UUIDs): TS vs WASM single vs WASM batch.
// - Result hashing: TS hashString (crypto.hash sha1, first 16 hex) vs WASM xxh3-64 hex and
//   WASM sha1 hashString, on ~2 KB (small-profile page JSON) and ~37 KB (large-profile) strings,
//   including the encodeInto copy into WASM memory.
// - murmurhash of the static query texts.
// All WASM timings include the shim (encoding into scratch, the export call, latin1 decode).
// Every loop stores its outputs into a preallocated array (ids are kept in real builds).
import { SCALES, RUNS, postsFor, gc, heapUsed, time, Results, lg, apiPosts } from "./lib.mjs"
import { Hasher } from "../src/hash.mjs"

const { createNodeId } = await import(lg("node/utils/create-node-id.js"))
const { partitionHash } = await import(lg("node/utils/partition-hash.js"))
const { murmurhash } = await import(lg("node/utils/murmurhash.js"))
const { hashString } = await import(lg("node/build/incremental.js"))

const results = new Results("hash")
const h = new Hasher()
const ns = (ms, calls) => ({
  median: (ms.median * 1e6) / calls,
  min: (ms.min * 1e6) / calls,
  max: (ms.max * 1e6) / calls,
})

/** warm up once, then time */
async function bench(fn) {
  await fn()
  gc()
  return time(fn, RUNS)
}

/** a Map memo per namespace around a createNodeId (identical for both sides) */
function memoized(fn) {
  const memo = new Map()
  const f = (name) => {
    let id = memo.get(name)
    if (id === undefined) memo.set(name, (id = fn(name)))
    return id
  }
  f.memo = memo
  return f
}

function largeNames(posts) {
  const names = []
  for (let i = 0; i < posts; i++) {
    names.push(`Post-${i}`, `Author-${(i * 13) % 200}`)
    const c1 = i % 30
    const c2 = (i * 7 + 3) % 30
    names.push(`Category-${c1}`)
    if (c2 !== c1) names.push(`Category-${c2}`)
    for (const off of [1, 2, 3, 97, 389, 1543]) {
      const id = (i + off) % posts
      if (id !== i) names.push(`Post-${id}`)
    }
  }
  return names
}

// result-like strings: page JSON of the small profile (~2 KB) and padded to ~37 KB (large)
const pagesJson = []
for await (const post of apiPosts(1000)) pagesJson.push(JSON.stringify({ data: { post } }))
const small = pagesJson.map((s) => s.slice(0, 2048))
const large = pagesJson.map((s, i) => {
  let t = s
  while (t.length < 37 * 1024) t += pagesJson[(i + t.length) % pagesJson.length]
  return t.slice(0, 37 * 1024)
})

for (const pages of SCALES) {
  const posts = postsFor(pages)

  // ---- createNodeId, small profile ----
  {
    const names = Array.from({ length: posts }, (_, i) => `Post-${i}`)
    const out = new Array(posts)
    const ts = await bench(() => {
      for (let i = 0; i < names.length; i++) out[i] = createNodeId(names[i])
    })
    const wasm = await bench(() => {
      for (let i = 0; i < names.length; i++) out[i] = h.createNodeId(names[i])
    })
    const batch = await bench(() => {
      const ids = h.createNodeIds(names)
      for (let i = 0; i < ids.length; i++) out[i] = ids[i]
    })
    results.add({
      n: pages,
      metric: `createNodeId small (${posts} calls) total`,
      ts,
      wasm,
      unit: "ms",
    })
    results.add({
      n: pages,
      metric: "createNodeId small per call",
      ts: ns(ts, posts),
      wasm: ns(wasm, posts),
      unit: "ns",
    })
    results.add({
      n: pages,
      metric: "createNodeId small per call, wasm batch(1000)",
      ts: ns(ts, posts),
      wasm: ns(batch, posts),
      unit: "ns",
    })
  }

  // ---- createNodeId, large-profile reference pattern, with/without memo ----
  {
    const names = largeNames(posts)
    const calls = names.length
    const out = new Array(calls)
    const ts = await bench(() => {
      for (let i = 0; i < calls; i++) out[i] = createNodeId(names[i])
    })
    const wasm = await bench(() => {
      for (let i = 0; i < calls; i++) out[i] = h.createNodeId(names[i])
    })
    // (fresh memo per run: a build starts with an empty one)
    const tsMemo = await bench(() => {
      const f = memoized(createNodeId)
      for (let i = 0; i < calls; i++) out[i] = f(names[i])
    })
    const wasmMemo = await bench(() => {
      const f = memoized((s) => h.createNodeId(s))
      for (let i = 0; i < calls; i++) out[i] = f(names[i])
    })
    const wasmBatch = await bench(() => {
      const ids = h.createNodeIds(names)
      for (let i = 0; i < calls; i++) out[i] = ids[i]
    })
    results.add({
      n: pages,
      metric: `createNodeId large (${calls} calls) total`,
      ts,
      wasm,
      unit: "ms",
    })
    results.add({
      n: pages,
      metric: "createNodeId large per call",
      ts: ns(ts, calls),
      wasm: ns(wasm, calls),
      unit: "ns",
    })
    results.add({
      n: pages,
      metric: "createNodeId large per call, both with JS memo",
      ts: ns(tsMemo, calls),
      wasm: ns(wasmMemo, calls),
      unit: "ns",
    })
    results.add({
      n: pages,
      metric: "createNodeId large per call, ts no memo vs wasm batch(1000)",
      ts: ns(ts, calls),
      wasm: ns(wasmBatch, calls),
      unit: "ns",
    })
    out.fill(undefined)
    // memory of the memo (JS heap, same structure on both sides) and of the WASM instance
    const before = heapUsed()
    const f = memoized(createNodeId)
    for (let i = 0; i < calls; i++) f(names[i])
    const memoBytes = heapUsed() - before
    results.add({
      n: pages,
      metric: `memo heap bytes (${f.memo.size} distinct)`,
      ts: memoBytes,
      wasm: memoBytes,
      unit: "B",
    })
  }

  // ---- partitionHash of node ids ----
  {
    const ids = h.createNodeIds(Array.from({ length: posts }, (_, i) => `Post-${i}`))
    const out = new Uint32Array(posts)
    const ts = await bench(() => {
      for (let i = 0; i < ids.length; i++) out[i] = partitionHash(ids[i])
    })
    const wasm = await bench(() => {
      for (let i = 0; i < ids.length; i++) out[i] = h.partitionHash(ids[i])
    })
    const batch = await bench(() => {
      out.set(h.partitionHashes(ids))
    })
    results.add({
      n: pages,
      metric: "partitionHash(uuid) per call",
      ts: ns(ts, posts),
      wasm: ns(wasm, posts),
      unit: "ns",
    })
    results.add({
      n: pages,
      metric: "partitionHash(uuid) per call, wasm batch(1000)",
      ts: ns(ts, posts),
      wasm: ns(batch, posts),
      unit: "ns",
    })
  }

  // ---- result hashing: hashString (sha1) vs xxh3 in WASM, one per page ----
  for (const [label, strs, count] of [
    ["2KB", small, pages],
    ["37KB", large, Math.ceil(pages / 10)],
  ]) {
    const out = new Array(strs.length)
    const ts = await bench(() => {
      for (let i = 0; i < count; i++) out[i % strs.length] = hashString(strs[i % strs.length])
    })
    const xx = await bench(() => {
      for (let i = 0; i < count; i++) out[i % strs.length] = h.xxh3_64Hex(strs[i % strs.length])
    })
    const sha = await bench(() => {
      for (let i = 0; i < count; i++) out[i % strs.length] = h.hashString(strs[i % strs.length])
    })
    // (the boundary copy alone: encodeInto of the same strings into a fixed buffer)
    const target = new Uint8Array(1 << 20)
    const enc = new TextEncoder()
    let w = 0
    const copy = await bench(() => {
      for (let i = 0; i < count; i++) w += enc.encodeInto(strs[i % strs.length], target).written
    })
    const kb = strs.reduce((a, s) => a + Buffer.byteLength(s), 0) / strs.length / 1024
    results.add({
      n: pages,
      metric: `result hash ${label} (${count}x) ts sha1 vs wasm xxh3-64 per call`,
      ts: ns(ts, count),
      wasm: ns(xx, count),
      unit: "ns",
    })
    results.add({
      n: pages,
      metric: `result hash ${label} ts sha1 vs wasm sha1 per call`,
      ts: ns(ts, count),
      wasm: ns(sha, count),
      unit: "ns",
    })
    results.add({
      n: pages,
      metric: `result hash ${label} per KB ts sha1 vs wasm xxh3-64`,
      ts: ns(ts, count * kb),
      wasm: ns(xx, count * kb),
      unit: "ns/KB",
    })
    results.add({
      n: pages,
      metric: `result hash ${label} encodeInto copy alone (of wasm xxh3 time)`,
      ts: null,
      wasm: ns(copy, count),
      unit: `ns (${w > 0 ? "" : "?"}of ${ns(xx, count).median.toFixed(0)} ns)`,
    })
  }

  // ---- murmurhash of the static query texts (build-time, a handful of calls in reality) ----
  {
    const texts = [
      "query { site { siteMetadata { title description } } }",
      "query PostById($id: String!) { post(id: { eq: $id }) { id title slug date readingTime body tags author { name } } }",
    ]
    const calls = 100_000
    const out = new Uint32Array(calls)
    const ts = await bench(() => {
      for (let i = 0; i < calls; i++) out[i] = murmurhash(texts[i & 1], 0)
    })
    const wasm = await bench(() => {
      for (let i = 0; i < calls; i++) out[i] = h.murmurhash(texts[i & 1], 0)
    })
    results.add({
      n: pages,
      metric: "murmurhash(query text) per call",
      ts: ns(ts, calls),
      wasm: ns(wasm, calls),
      unit: "ns",
    })
  }

  results.add({
    n: pages,
    metric: "wasm instance bytes in use / committed",
    ts: null,
    wasm: h.bytesInUse(),
    unit: `B (committed ${h.bytesCommitted()})`,
  })
  // fixed per-thread cost of the hashing itself: TS keeps a 4 KB hash input buffer + 36-byte uuid
  // buffer (create-node-id.ts:16-17); a Hasher commits its whole linear memory (scratch in/out
  // 2 MiB + heap) in every thread that loads it (main + each query worker)
  results.add({
    n: pages,
    metric: "fixed per-thread bytes (ts buffers vs wasm committed)",
    ts: 4096 + 36,
    wasm: h.bytesCommitted(),
    unit: "B",
  })
}
