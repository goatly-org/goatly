#!/usr/bin/env node
// Parity of lg-node-index (through src/node-index-store.mjs / src/node-index.mjs) with the real
// LogFileDataStore (packages/little-gatsby/dist/node/datastore/logfile/index.js) on generated API
// data. Run: node --expose-gc bench/node-index-parity.mjs [--n 20000]
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { lg, opt } from "./lib.mjs"
import { apiNodes, CHILD_OWNER, rng } from "./node-index-data.mjs"
import { WasmLogStore } from "../src/node-index-store.mjs"

const { LogFileDataStore } = await import(lg("node/datastore/logfile/index.js"))
const { recordNodeChange, recordNodeDelete, takeNodeChanges, resetNodeChanges } = await import(
  lg("node/redux/node-changes.js")
)

const N = Number(opt("--n", 20000))
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-node-index-parity-"))
let checks = 0
let failures = 0
const check = async (name, fn) => {
  try {
    await fn()
    checks++
    console.log(`ok   ${name}`)
  } catch (e) {
    failures++
    console.log(`FAIL ${name}: ${e.message.split("\n").slice(0, 30).join("\n")}`)
  }
}

const random = rng(11)
const nodes = await apiNodes(N)
console.log(`${nodes.length} nodes (${N} posts) in ${root}`)
const tsDir = path.join(root, "ts")
const wDir = path.join(root, "wasm")
const ts = new LogFileDataStore({ dir: tsDir })
const ws = new WasmLogStore({ dir: wDir })
// the reducer's bookkeeping on the TS side (CREATE_NODE / DELETE_NODE in redux/reducers.ts)
const touched = new Set()
const create = (node) => {
  const previousType = ts.getNodeType(node.id)
  ts.setNode(node)
  recordNodeChange(node, previousType)
  touched.add(node.id)
  ws.setNode(node)
}
const remove = (node) => {
  const storedType = ts.getNodeType(node.id)
  ts.deleteNode(node)
  recordNodeDelete(node, storedType)
  touched.delete(node.id)
  ws.deleteNode(node)
}

resetNodeChanges()
for (const node of nodes) create(node)
await ts.ready()
await ws.ready()

const types = () => ts.getTypes()
function compareStores(label, a, w) {
  check(`${label}: getTypes`, () => assert.deepEqual(w.idx.getTypes(), a.getTypes()))
  check(`${label}: countNodes`, () => {
    assert.equal(w.idx.countNodes(), a.countNodes())
    for (const t of a.getTypes()) assert.equal(w.idx.countNodes(t), a.countNodes(t), t)
  })
  check(`${label}: getNodeIdsByType order`, () => {
    for (const t of a.getTypes()) assert.deepEqual(w.getNodeIdsByType(t), a.getNodeIdsByType(t), t)
  })
  const ids = [...a.inspect().ids()]
  check(
    `${label}: getNodeType / getNodeParent / getNodeDigest of ${ids.length} ids (+ unknown ids)`,
    () => {
      for (const id of [...ids, "missing", "00000000-0000-0000-0000-000000000000"]) {
        assert.equal(w.getNodeType(id), a.getNodeType(id), id)
        assert.equal(w.getNodeParent(id), a.getNodeParent(id), id)
        assert.equal(w.getNodeDigest(id), a.getNodeDigest(id), id)
      }
    },
  )
  return ids
}

function compareRecords(label, a, w, ids) {
  check(`${label}: locate() = LogFileDataStore record offset + size, record bytes equal`, () => {
    const info = a.inspect()
    const fd = fs.openSync(path.join(tsDir, info.dataId ? `data-${info.dataId}` : ""), "r")
    try {
      for (const id of ids) {
        const rec = info.record(id)
        assert.equal(w.idx.locate(id), 1, id)
        assert.equal(w.idx.loc.off, rec.offset, `offset of ${id}`)
        assert.equal(w.idx.loc.len, rec.size, `size of ${id}`)
        const mine = w.readRecord(id)
        const theirs = Buffer.allocUnsafe(rec.size)
        fs.readSync(fd, theirs, 0, rec.size, rec.fileOffset)
        assert.ok(mine.equals(theirs), `record bytes of ${id}`)
      }
    } finally {
      fs.closeSync(fd)
    }
  })
  check(`${label}: decoded nodes equal`, () => {
    for (const id of ids.filter((_, i) => i % 97 === 0))
      assert.deepEqual(w.getNode(id), a.getNode(id), id)
  })
}

let ids = compareStores("ingest", ts, ws)
compareRecords("ingest", ts, ws, ids)

check("digest compare (createNode's same-digest check)", () => {
  for (const id of ids) {
    const d = ts.getNodeDigest(id)
    assert.equal(ws.idx.digestEquals(id, d), true, id)
    if (d)
      assert.equal(
        ws.idx.digestEquals(id, d.slice(0, -1) + (d.at(-1) === "0" ? "1" : "0")),
        false,
        id,
      )
  }
  assert.equal(ws.idx.digestEquals("missing", null), false)
})

// ---- changes: updates (new digests), deletes, a retype, re-creates; nodeChanges --------------
const token = ws.idx.mark()
takeNodeChanges()
const posts = nodes.filter((n) => n.internal.type === "Post")
const changed = []
for (const post of posts) {
  const r = random()
  if (r < 0.01) {
    const updated = {
      ...post,
      title: post.title + " (edited)",
      internal: { ...post.internal, contentDigest: post.internal.contentDigest.replace(/^./, "f") },
    }
    create(updated)
    changed.push(updated)
  } else if (r < 0.015) remove(post)
}
// (a retype: the node moves to the end of the insertion order of its new type)
const retyped = { ...posts[3], internal: { ...posts[3].internal, type: "Page" } }
create(retyped)
// (deleted, then created again: at the end of the insertion order)
const again = posts.find((p) => !ts.getNodeType(p.id))
if (again) create(again)
await ts.ready()
await ws.ready()
ids = compareStores("after changes", ts, ws)
compareRecords("after changes", ts, ws, ids)
check("changedSince = nodeChanges (ids, deleted, types)", () => {
  const tsChanges = takeNodeChanges()
  const { ords, types, deleted } = ws.idx.changedSince(token)
  const mine = new Map()
  const wIds = ws.idx.idsOf(ords)
  for (let i = 0; i < ords.length; i++)
    mine.set(wIds[i], deleted[i] ? null : ws.idx.typeName(types[i]))
  assert.equal(mine.size, tsChanges.size)
  for (const [id, state] of tsChanges) assert.equal(mine.get(id), state ? state[1] : null, id)
})

// ---- stale nodes: a new run touches 99% (not every parent) ----------------------------------
function tsStale(ds, nodesTouched, statefulSourcePlugins) {
  // verbatim from packages/little-gatsby/src/node/bootstrap.ts:205-238 (deleteStaleNodes, typed
  // path), with getNode = ds.getNode and the store passed in
  const getNode = (id) => ds.getNode(id)
  const stale = []
  const isStateful = (node) => !!node && statefulSourcePlugins.has(node.internal.owner ?? "")
  const ownerIsStateful = (id) => {
    const owner = statefulSourcePlugins.size ? ds.getNodeOwner?.(id) : undefined
    return owner !== undefined && statefulSourcePlugins.has(owner)
  }
  const rootIdOf = (id) => {
    const seen = new Set()
    let current = id
    for (;;) {
      seen.add(current)
      const parent = ds.getNodeParent(current)
      if (!parent || seen.has(parent) || ds.getNodeType?.(parent) === undefined) return current
      current = parent
    }
  }
  for (const type of ds.getTypes()) {
    if (type === "SitePage") continue
    for (const id of ds.getNodeIdsByType(type)) {
      const rootId = rootIdOf(id)
      if (nodesTouched.has(rootId)) continue
      if (ownerIsStateful(id) || (rootId !== id && ownerIsStateful(rootId))) continue
      const node = getNode(id)
      if (!node || isStateful(node) || isStateful(getNode(rootId))) continue
      stale.push(node)
    }
  }
  return stale.map((n) => n.id)
}
const nextRun = new Set(ids.filter(() => random() >= 0.01))
ws.idx.clearTouched()
ws.idx.touch([...nextRun])
for (const stateful of [new Set(), new Set([CHILD_OWNER])]) {
  check(`stale nodes (deleteStaleNodes), stateful: [${[...stateful]}]`, () => {
    const want = tsStale(ts, nextRun, stateful)
    assert.ok(want.length > 0)
    assert.deepEqual(ws.idx.staleIds(stateful), want)
  })
}

// ---- image round trip + log frames + torn tails ---------------------------------------------
await ts.persist()
ws.persist()
const snapshot = (w) =>
  Object.fromEntries(w.idx.getTypes().map((t) => [t, w.getNodeIdsByType(t).slice()]))
const states = [snapshot(ws)]
check("image round trip (fresh WasmLogStore.load vs the writer)", () => {
  const r = new WasmLogStore({ dir: wDir, readonly: true })
  assert.ok(r.load())
  compareStores("image", ts, r)
  r.close()
})
for (let f = 0; f < 3; f++) {
  for (const post of posts.filter(() => random() < 0.003)) {
    if (ts.getNodeType(post.id))
      create({
        ...post,
        internal: { ...post.internal, contentDigest: `frame${f}-${post.internal.contentDigest}` },
      })
    else create(post)
  }
  for (const post of posts.filter(() => random() < 0.001)) if (ts.getNodeType(post.id)) remove(post)
  await ts.persist()
  ws.persist()
  states.push(snapshot(ws))
}
const logFile = path.join(wDir, "index.lglog")
await check("image + 3 log frames: fresh loads (TS and WASM) agree", () => {
  assert.ok(fs.statSync(logFile).size > 0)
  const a = new LogFileDataStore({ dir: tsDir, readonly: true })
  const w = new WasmLogStore({ dir: wDir, readonly: true })
  return a.load().then((loaded) => {
    assert.ok(loaded)
    assert.ok(w.load())
    const ids = compareStores("reloaded", a, w)
    assert.ok(ids.length > 0)
    assert.deepEqual(snapshot(w), states.at(-1))
    a.close()
    w.close()
  })
})
check("torn log tails replay the complete frames (writer truncates)", () => {
  const log = fs.readFileSync(logFile)
  const cuts = [0, 1, 31, 32, 100]
  for (let i = 0; i < 40; i++) cuts.push(Math.floor(random() * log.length))
  // frame boundaries: replay each prefix once to learn them
  for (const cut of cuts) {
    const copy = path.join(root, `torn-${cut}`)
    fs.cpSync(wDir, copy, { recursive: true })
    fs.writeFileSync(path.join(copy, "index.lglog"), log.subarray(0, cut))
    const w = new WasmLogStore({ dir: copy })
    assert.ok(w.load({ verify: false }))
    const size = fs.statSync(path.join(copy, "index.lglog")).size
    const k = states.findIndex((s) => JSON.stringify(s) === JSON.stringify(snapshot(w)))
    assert.ok(k >= 0, `cut ${cut}: the state matches one after a complete frame`)
    assert.ok(size <= cut, `cut ${cut}: truncated to the complete frames (${size})`)
    w.close()
    fs.rmSync(copy, { recursive: true, force: true })
  }
})

check("writer after loading the image: delete, then puts (copy-on-write grows the memory)", () => {
  const copy = path.join(root, "cow")
  fs.cpSync(wDir, copy, { recursive: true })
  const w = new WasmLogStore({ dir: copy })
  assert.ok(w.load({ verify: false }))
  const victim = w.getNodeIdsByType("Post")[0]
  const committed = w.idx.bytesCommitted()
  w.deleteNode({ id: victim })
  w.idx.clearTouched()
  for (let i = 0; i < 50; i++)
    w.setNode({
      id: `cow-${i}`,
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: `c${i}`, owner: "o" },
    })
  w.flush()
  assert.equal(w.getNodeType(victim), undefined)
  for (let i = 0; i < 50; i++) assert.equal(w.getNodeType(`cow-${i}`), "Post")
  assert.equal(w.getNode("cow-7").internal.contentDigest, "c7")
  console.log(`     (memory ${committed} -> ${w.idx.bytesCommitted()} bytes committed)`)
  w.close()
  fs.rmSync(copy, { recursive: true, force: true })
})

ts.close()
ws.close()

// ---- edge cases: odd ids/digests/parents/owners, duplicates and deletes inside one batch, a
// type emptied and refilled, then a writer that continues after loading its image --------------
await check(
  "edge cases vs LogFileDataStore (unicode, empty, null fields, in-batch dups, writer after load)",
  async () => {
    const eTs = path.join(root, "edge-ts")
    const eW = path.join(root, "edge-wasm")
    let a = new LogFileDataStore({ dir: eTs })
    let w = new WasmLogStore({ dir: eW })
    const set = (n) => (a.setNode(n), w.setNode(n))
    const del = (n) => (a.deleteNode(n), w.deleteNode(n))
    const hex = "0123456789abcdef0123456789abcdef"
    const mk = (id, type, internal = {}, extra = {}) => ({
      id,
      children: [],
      parent: null,
      ...extra,
      internal: { type, contentDigest: hex, owner: "o", ...internal },
    })
    const odd = [
      mk("nöde-🚀-ünïcode", "Odd"),
      mk("", "Odd", { contentDigest: "" }),
      mk("ABCDEF01-2345-6789-ABCD-EF0123456789", "Odd", { contentDigest: hex.toUpperCase() }),
      mk("abcdef01-2345-6789-abcd-ef0123456789", "Odd", { contentDigest: undefined }),
      mk("abcdef01-2345-6789-abcd-ef012345678g", "Odd", { contentDigest: 42 }),
      mk("x-parent-self", "Odd", { owner: undefined }, { parent: "x-parent-self" }),
      mk("x-parent-num", "Odd", { owner: null }, { parent: 7 }),
      mk("x-parent-empty", "Odd", { contentDigest: "not-hex-🙂" }, { parent: "" }),
      mk("x-parent-uni", "Ödd", {}, { parent: "nöde-🚀-ünïcode" }),
      mk("x-parent-unknown", "Ödd", {}, { parent: "gone-🙈" }),
      mk("x-dup", "Odd", { contentDigest: "a" }),
      mk("x-dup", "Odd", { contentDigest: "b" }),
      mk("x-retype", "Odd"),
      mk("x-retype", "Ödd"),
      mk("x-del-pending", "Odd"),
    ]
    for (const n of odd) set(n)
    del(mk("x-del-pending", "Odd"))
    set(mk("x-del-pending", "Odd", { contentDigest: "again" }))
    del(mk("never-existed", "Odd"))
    // (a type emptied and filled again keeps its place in getTypes)
    set(mk("solo", "Solo"))
    ;(await a.ready(), await w.ready())
    del(mk("solo", "Solo"))
    set(mk("after-solo", "Later"))
    set(mk("solo", "Solo"))
    ;(await a.ready(), await w.ready())
    const all = () => [...a.inspect().ids(), "never-existed", "gone-🙈", "x"]
    const same = (label) => {
      assert.deepEqual(w.idx.getTypes(), a.getTypes(), `${label}: types`)
      assert.equal(w.idx.countNodes(), a.countNodes(), `${label}: count`)
      for (const t of a.getTypes())
        assert.deepEqual(w.getNodeIdsByType(t), a.getNodeIdsByType(t), `${label}: ${t}`)
      for (const id of all()) {
        assert.equal(
          w.getNodeType(id),
          a.getNodeType(id),
          `${label}: type of ${JSON.stringify(id)}`,
        )
        assert.equal(
          w.getNodeParent(id),
          a.getNodeParent(id),
          `${label}: parent of ${JSON.stringify(id)}`,
        )
        assert.equal(
          w.getNodeDigest(id),
          a.getNodeDigest(id),
          `${label}: digest of ${JSON.stringify(id)}`,
        )
        if (!a.readonly)
          assert.equal(
            w.idx.getNodeOwner(id),
            a.getNodeOwner(id),
            `${label}: owner of ${JSON.stringify(id)}`,
          )
        // createNode's check: getNodeDigest(id) === node.internal.contentDigest (for several digests)
        for (const d of [a.getNodeDigest(id), undefined, "", hex, "b"])
          assert.equal(
            w.idx.digestEquals(id, d),
            a.getNodeType(id) !== undefined && a.getNodeDigest(id) === d,
            `${label}: digestEquals(${JSON.stringify(id)}, ${d})`,
          )
        const info = a.getNodeType(id) !== undefined && a.inspect().record(id)
        if (info) {
          assert.equal(w.idx.locate(id), 1)
          assert.equal(w.idx.loc.off, info.offset, `${label}: offset of ${JSON.stringify(id)}`)
          assert.equal(w.idx.loc.len, info.size, `${label}: size of ${JSON.stringify(id)}`)
        }
      }
    }
    same("edge ingest")
    // a node larger than the 1 MiB scratch (70k children, 400 KB of fields): its own put buffer
    {
      const kids = Array.from({ length: 70_000 }, (_, i) => `kid-${i}-ü`)
      const big = (last) => ({
        ...mk("big-node", "Big"),
        children: [...kids.slice(0, -1), last],
        fields: { blob: "x".repeat(400_000) },
      })
      const token = w.idx.mark()
      set(big(kids.at(-1)))
      set(mk("after-big", "Odd"))
      ;(await a.ready(), await w.ready())
      const d1 = w.idx.changedSince(token)
      const at = [...w.idx.idsOf(d1.ords)].indexOf("big-node")
      assert.ok(at >= 0, "big node changed")
      const t2 = w.idx.mark()
      set(big("other-last-kid"))
      ;(await a.ready(), await w.ready())
      const d2 = w.idx.changedSince(t2)
      assert.notEqual(
        `${d1.digests[2 * at]}:${d1.digests[2 * at + 1]}`,
        `${d2.digests[0]}:${d2.digests[1]}`,
        "node digest sees the last child",
      )
      const t3 = w.idx.mark()
      set(big(kids.at(-1)))
      ;(await a.ready(), await w.ready())
      const d3 = w.idx.changedSince(t3)
      assert.equal(
        `${d1.digests[2 * at]}:${d1.digests[2 * at + 1]}`,
        `${d3.digests[0]}:${d3.digests[1]}`,
        "same node, same digest",
      )
      same("edge big node")
    }
    ;(await a.persist(), w.persist())
    ;(a.close(), w.close())
    // the writer continues after loading the image (copy-on-write of image columns), then reloads
    a = new LogFileDataStore({ dir: eTs })
    w = new WasmLogStore({ dir: eW })
    assert.ok(await a.load())
    assert.ok(w.load())
    same("edge loaded")
    w.idx.clearTouched()
    w.idx.touch(["x-dup", "nöde-🚀-ünïcode"])
    del(mk("x-parent-uni", "Ödd"))
    set(mk("new-after-load-ü", "Odd", {}, { parent: "x-dup" }))
    set(mk("x-dup", "Odd", { contentDigest: "c" }))
    for (let i = 0; i < 3000; i++)
      set(
        mk(
          `bulk-${i}`,
          "Bulk",
          { contentDigest: `d${i}` },
          i % 7 ? {} : { parent: "nöde-🚀-ünïcode" },
        ),
      )
    ;(await a.ready(), await w.ready())
    same("edge writer after load")
    assert.deepEqual(
      w.idx.staleIds(),
      tsStale(
        a,
        new Set([
          "x-dup",
          "nöde-🚀-ünïcode",
          "new-after-load-ü",
          ...Array.from({ length: 3000 }, (_, i) => `bulk-${i}`),
        ]),
        new Set(),
      ),
    )
    ;(await a.persist(), w.persist())
    ;(a.close(), w.close())
    a = new LogFileDataStore({ dir: eTs, readonly: true })
    w = new WasmLogStore({ dir: eW, readonly: true })
    assert.ok(await a.load())
    assert.ok(w.load())
    same("edge reloaded (image + log frame)")
    ;(a.close(), w.close())
  },
)

fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed, ${failures} failed`)
process.exitCode = failures ? 1 : 0
