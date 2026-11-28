#!/usr/bin/env node
// Streaming analysis of a V8 .heapsnapshot (multi-GB files: the snapshot is never JSON.parse'd as a
// whole; nodes/edges go into typed arrays, strings are decoded one by one).
//
//   node --max-old-space-size=8192 heap-analyze.mjs <file.heapsnapshot> [--json out.json]
//        [--top 40] [--tree-min-mb 4] [--holders LogFileDataStore,NodeCache,...]
//
// Computes the dominator tree (Lengauer-Tarjan; weak edges ignored, like DevTools), retained sizes,
// a class summary (self size, count, retained size counted once per class subtree, like DevTools'
// "Summary" view), the dominator tree above --tree-min-mb with each node's shortest retaining path
// (edge names from the GC roots), and for every instance of the --holders classes the retained size
// of each of its properties (e.g. LogFileDataStore.addresses).
import fs from "node:fs"

const args = process.argv.slice(2)
const file = args[0]
const opt = (n, f) => (args.indexOf(n) === -1 ? f : args[args.indexOf(n) + 1])
const jsonOut = opt("--json")
const topN = Number(opt("--top", 40))
const treeMin = Number(opt("--tree-min-mb", 4)) * 1048576
const holderNames = opt(
  "--holders",
  "LogFileDataStore,NodeCache,PendingBytes,Packr,Unpackr,ResultCache,LocalNodeModel,QueryDependencies,GatsbyCache,SqliteBackend,RunFilesBackend,MemoryBackend,AssetResolver,Reporter",
).split(",")

// ---- streaming reader -------------------------------------------------------------------------------
const fd = fs.openSync(file, "r")
const size = fs.fstatSync(fd).size
const CHUNK = 64 << 20
let buf = Buffer.alloc(0)
let bufPos = 0 // file offset of buf[0]
let i = 0 // index into buf
function fill() {
  // keep the unread tail, read the next chunk
  const tail = buf.subarray(i)
  const next = Buffer.allocUnsafe(tail.length + CHUNK)
  tail.copy(next)
  const n = fs.readSync(fd, next, tail.length, CHUNK, bufPos + buf.length)
  bufPos += i
  buf = next.subarray(0, tail.length + n)
  i = 0
  return n > 0
}
function peekByte() {
  if (i >= buf.length && !fill()) return -1
  return buf[i]
}
/** advance until after `marker` (ascii) */
function seek(marker) {
  const m = Buffer.from(marker)
  for (;;) {
    const at = buf.indexOf(m, i)
    if (at !== -1) {
      i = at + m.length
      return
    }
    i = Math.max(i, buf.length - m.length)
    if (!fill()) throw new Error(`marker ${marker} not found`)
  }
}
/** read numbers of a flat JSON array (after '[') into `out` until ']' */
function readNumbers(out) {
  let n = 0
  let cur = 0
  let inNum = false
  for (;;) {
    if (i >= buf.length && !fill()) throw new Error("eof in array")
    const end = buf.length
    while (i < end) {
      const c = buf[i++]
      if (c >= 48 && c <= 57) {
        cur = cur * 10 + (c - 48)
        inNum = true
      } else {
        if (inNum) {
          out[n++] = cur
          cur = 0
          inNum = false
        }
        if (c === 93) return n // ]
      }
    }
  }
}
/** skip a (possibly nested) JSON array whose '[' was consumed */
function skipArray() {
  let depth = 1
  let inStr = false
  for (;;) {
    if (i >= buf.length && !fill()) throw new Error("eof")
    const c = buf[i++]
    if (inStr) {
      if (c === 92) i++
      else if (c === 34) inStr = false
    } else if (c === 34) inStr = true
    else if (c === 91) depth++
    else if (c === 93 && --depth === 0) return
  }
}
/** read the strings array (after '[') */
function readStrings() {
  const out = []
  for (;;) {
    let c = peekByte()
    while (c === 44 || c === 10 || c === 13 || c === 32) {
      i++
      c = peekByte()
    }
    if (c === 93) {
      i++
      return out
    }
    if (c !== 34) throw new Error(`string expected at ${bufPos + i}: ${String.fromCharCode(c)}`)
    // find the closing quote
    let j = i + 1
    let escaped = false
    for (;;) {
      if (j >= buf.length) {
        const rel = j - i
        if (!fill()) throw new Error("eof in string")
        j = i + rel
        continue
      }
      const d = buf[j]
      if (escaped) escaped = false
      else if (d === 92) escaped = true
      else if (d === 34) break
      j++
    }
    const raw = buf.subarray(i, j + 1)
    out.push(
      raw.indexOf(92) === -1
        ? raw.toString("utf8", 1, raw.length - 1)
        : JSON.parse(raw.toString("utf8")),
    )
    i = j + 1
  }
}

const t0 = performance.now()
const log = (m) => console.error(`[${((performance.now() - t0) / 1000).toFixed(1)}s] ${m}`)
fill()
const head = buf.toString("utf8", 0, Math.min(buf.length, 1 << 20))
const nodesAt = head.indexOf('"nodes":[')
const meta = JSON.parse(head.slice(0, nodesAt).replace(/,\s*$/, "") + "}").snapshot
const NF = meta.meta.node_fields.length
const EF = meta.meta.edge_fields.length
const nodeTypes = meta.meta.node_types[0]
const edgeTypes = meta.meta.edge_types[0]
const N = meta.node_count
const E = meta.edge_count
log(`${file}: ${(size / 1048576).toFixed(0)} MB, ${N} nodes, ${E} edges`)
seek('"nodes":[')
const nodes = new Uint32Array(N * NF)
if (readNumbers(nodes) !== N * NF) throw new Error("node count mismatch")
log("nodes read")
seek('"edges":[')
const edges = new Uint32Array(E * EF)
if (readNumbers(edges) !== E * EF) throw new Error("edge count mismatch")
log("edges read")
seek('"strings":[')
const strings = readStrings()
log(`${strings.length} strings read`)
fs.closeSync(fd)

// ---- graph ------------------------------------------------------------------------------------------
const nf = Object.fromEntries(meta.meta.node_fields.map((f, k) => [f, k]))
const ef = Object.fromEntries(meta.meta.edge_fields.map((f, k) => [f, k]))
const T_WEAK = edgeTypes.indexOf("weak")
const T_SHORTCUT = edgeTypes.indexOf("shortcut")
const T_ELEMENT = edgeTypes.indexOf("element")
const T_HIDDEN = edgeTypes.indexOf("hidden")
const NT = (n) => nodeTypes[nodes[n * NF + nf.type]]
const nameOf = (n) => strings[nodes[n * NF + nf.name]]
const selfSize = new Float64Array(N)
const firstEdge = new Uint32Array(N + 1)
for (let n = 0, e = 0; n < N; n++) {
  firstEdge[n] = e
  e += nodes[n * NF + nf.edge_count]
  selfSize[n] = nodes[n * NF + nf.self_size]
  if (n === N - 1) firstEdge[N] = e
}
const eTo = (e) => edges[e * EF + ef.to_node] / NF
const eType = (e) => edges[e * EF + ef.type]
const eName = (e) => {
  const t = eType(e)
  const v = edges[e * EF + ef.name_or_index]
  return t === T_ELEMENT || t === T_HIDDEN ? `[${v}]` : strings[v]
}
const usable = (e) => {
  const t = eType(e)
  return t !== T_WEAK && t !== T_SHORTCUT
}
// DevTools also skips edges from the root's "(GC roots)" shortcuts; we keep strong edges only.

// ---- Lengauer-Tarjan dominators (iterative) -----------------------------------------------------------
const UNSET = 0xffffffff
const semi = new Uint32Array(N).fill(UNSET) // dfs number
const vertex = new Uint32Array(N)
const parent = new Uint32Array(N)
const label = new Uint32Array(N)
const ancestor = new Uint32Array(N).fill(UNSET)
const idom = new Uint32Array(N).fill(UNSET)
{
  // iterative DFS from node 0
  const stackNode = new Uint32Array(N)
  const stackEdge = new Uint32Array(N)
  let sp = 0
  let count = 0
  semi[0] = count
  vertex[count++] = 0
  label[0] = 0
  stackNode[0] = 0
  stackEdge[0] = firstEdge[0]
  sp = 1
  while (sp) {
    const v = stackNode[sp - 1]
    let e = stackEdge[sp - 1]
    let pushed = false
    for (; e < firstEdge[v + 1]; e++) {
      if (!usable(e)) continue
      const w = eTo(e)
      if (semi[w] === UNSET) {
        stackEdge[sp - 1] = e + 1
        parent[w] = v
        semi[w] = count
        vertex[count++] = w
        label[w] = w
        stackNode[sp] = w
        stackEdge[sp] = firstEdge[w]
        sp++
        pushed = true
        break
      }
    }
    if (!pushed) sp--
  }
  var reached = count
}
log(`dfs: ${reached} of ${N} nodes reachable`)
// predecessors (reverse CSR) of reachable nodes
const predStart = new Uint32Array(N + 1)
for (let v = 0; v < N; v++) {
  if (semi[v] === UNSET) continue
  for (let e = firstEdge[v]; e < firstEdge[v + 1]; e++) if (usable(e)) predStart[eTo(e) + 1]++
}
for (let v = 0; v < N; v++) predStart[v + 1] += predStart[v]
const preds = new Uint32Array(predStart[N])
{
  const fillAt = predStart.slice(0, N)
  for (let v = 0; v < N; v++) {
    if (semi[v] === UNSET) continue
    for (let e = firstEdge[v]; e < firstEdge[v + 1]; e++) if (usable(e)) preds[fillAt[eTo(e)]++] = v
  }
}
log("predecessors built")
const evalStack = new Uint32Array(N)
function compress(v) {
  // iterative path compression
  let sp = 0
  let u = v
  while (ancestor[ancestor[u]] !== UNSET) {
    evalStack[sp++] = u
    u = ancestor[u]
  }
  while (sp) {
    const x = evalStack[--sp]
    const a = ancestor[x]
    if (semi[label[a]] < semi[label[x]]) label[x] = label[a]
    ancestor[x] = ancestor[a]
  }
}
function evaluate(v) {
  if (ancestor[v] === UNSET) return v
  compress(v)
  return label[v]
}
const bucketHead = new Uint32Array(N).fill(UNSET)
const bucketNext = new Uint32Array(N).fill(UNSET)
for (let k = reached - 1; k >= 1; k--) {
  const w = vertex[k]
  for (let p = predStart[w]; p < predStart[w + 1]; p++) {
    const v = preds[p]
    if (semi[v] === UNSET) continue
    const u = evaluate(v)
    if (semi[u] < semi[w]) semi[w] = semi[u]
  }
  const sw = vertex[semi[w]]
  bucketNext[w] = bucketHead[sw]
  bucketHead[sw] = w
  const pw = parent[w]
  ancestor[w] = pw // link
  for (let v = bucketHead[pw]; v !== UNSET; v = bucketNext[v]) {
    const u = evaluate(v)
    idom[v] = semi[u] < semi[v] ? u : pw
  }
  bucketHead[pw] = UNSET
}
for (let k = 1; k < reached; k++) {
  const w = vertex[k]
  if (idom[w] !== vertex[semi[w]]) idom[w] = idom[idom[w]]
}
idom[0] = 0
log("dominators computed")
const retained = Float64Array.from(selfSize)
for (let k = reached - 1; k >= 1; k--) {
  const w = vertex[k]
  retained[idom[w]] += retained[w]
}
let unreachableSize = 0
for (let v = 0; v < N; v++) if (semi[v] === UNSET) unreachableSize += selfSize[v]
let totalSelf = 0
for (let v = 0; v < N; v++) totalSelf += selfSize[v]
log(
  `retained sizes: root ${(retained[0] / 1048576).toFixed(1)} MB, all self ${(totalSelf / 1048576).toFixed(1)} MB`,
)

// ---- class keys -------------------------------------------------------------------------------------
const classIds = new Map()
const classNames = []
const classOf = new Uint32Array(N)
function classKey(v) {
  const t = NT(v)
  if (t === "object" || t === "closure" || t === "native" || t === "synthetic") {
    const n = nameOf(v)
    return t === "closure"
      ? `(closure) ${n}`
      : t === "native"
        ? `(native) ${n.length > 60 ? n.slice(0, 60) : n}`
        : n
  }
  if (t === "string" || t === "concatenated string" || t === "sliced string") return `(${t})`
  if (t === "array" || t === "hidden" || t === "code" || t === "object shape") {
    const n = nameOf(v)
    return `(${t}) ${n.length > 50 ? n.slice(0, 50) : n}`
  }
  return `(${t})`
}
for (let v = 0; v < N; v++) {
  const k = classKey(v)
  let id = classIds.get(k)
  if (id === undefined) {
    id = classNames.length
    classIds.set(k, id)
    classNames.push(k)
  }
  classOf[v] = id
}
// dominator tree children (CSR)
const childStart = new Uint32Array(N + 1)
for (let k = 1; k < reached; k++) childStart[idom[vertex[k]] + 1]++
for (let v = 0; v < N; v++) childStart[v + 1] += childStart[v]
const children = new Uint32Array(childStart[N])
{
  const at = childStart.slice(0, N)
  for (let k = 1; k < reached; k++) {
    const w = vertex[k]
    children[at[idom[w]]++] = w
  }
}
// class summary: retained counted for members without a same-class dominator ancestor
const C = classNames.length
const cSelf = new Float64Array(C)
const cCount = new Float64Array(C)
const cRetained = new Float64Array(C)
const active = new Uint32Array(C)
{
  const stack = new Uint32Array(reached * 2)
  let sp = 0
  stack[sp++] = 0
  // two-phase: push (v | enter), pop marks exit via high bit array
  const exited = new Uint8Array(N)
  while (sp) {
    const v = stack[sp - 1]
    if (!exited[v]) {
      exited[v] = 1
      const c = classOf[v]
      cSelf[c] += selfSize[v]
      cCount[c]++
      if (active[c] === 0) cRetained[c] += retained[v]
      active[c]++
      for (let p = childStart[v]; p < childStart[v + 1]; p++) stack[sp++] = children[p]
    } else {
      sp--
      active[classOf[v]]--
    }
  }
}
log("class summary")

// ---- shortest retaining paths (BFS, strong edges) ---------------------------------------------------
const bfsParentEdge = new Uint32Array(N).fill(UNSET)
const bfsParent = new Uint32Array(N).fill(UNSET)
{
  const q = new Uint32Array(N)
  let h = 0
  let t = 0
  q[t++] = 0
  bfsParent[0] = 0
  while (h < t) {
    const v = q[h++]
    for (let e = firstEdge[v]; e < firstEdge[v + 1]; e++) {
      if (!usable(e)) continue
      const w = eTo(e)
      if (bfsParent[w] !== UNSET) continue
      bfsParent[w] = v
      bfsParentEdge[w] = e
      q[t++] = w
    }
  }
}
function pathOf(v, max = 9) {
  const parts = []
  while (v !== 0 && parts.length < 40) {
    const e = bfsParentEdge[v]
    const p = bfsParent[v]
    const pn = classKey(p)
    parts.push(`${eName(e)}`)
    if (p !== 0 && parts.length >= max && !/^\(/.test(pn)) {
      parts.push(`${pn}`)
      break
    }
    v = p
  }
  return parts.reverse().join(" › ")
}
/** a readable name for a node: class plus a short string value / map size */
function describe(v) {
  const t = NT(v)
  let s = classKey(v)
  if (t === "string") s += ` "${nameOf(v).slice(0, 40)}"`
  return s
}
const MB = (b) => +(b / 1048576).toFixed(2)

// dominator tree above the threshold
const tree = []
function walk(v, depth) {
  const kids = []
  for (let p = childStart[v]; p < childStart[v + 1]; p++)
    if (retained[children[p]] >= treeMin) kids.push(children[p])
  kids.sort((a, b) => retained[b] - retained[a])
  for (const k of kids) {
    // the children below the threshold summed
    tree.push({
      depth,
      node: k,
      retainedMB: MB(retained[k]),
      selfMB: MB(selfSize[k]),
      what: describe(k),
      path: pathOf(k),
    })
    if (depth < 12) walk(k, depth + 1)
  }
}
walk(0, 0)

// holders: retained size per property of each instance
const holders = []
for (let v = 0; v < N; v++) {
  const t = NT(v)
  if (t !== "object") continue
  const n = nameOf(v)
  if (!holderNames.includes(n)) continue
  const props = []
  for (let e = firstEdge[v]; e < firstEdge[v + 1]; e++) {
    if (!usable(e)) continue
    const w = eTo(e)
    if (retained[w] < 65536) continue
    // size (entries) of a Map/Set: "table" hidden array length is not exposed; give its self size
    props.push({
      prop: eName(e),
      what: describe(w),
      retainedMB: MB(retained[w]),
      dominatedByHolder: idom[w] === v,
      idom: idom[w] === v ? undefined : describe(idom[w]),
    })
  }
  props.sort((a, b) => b.retainedMB - a.retainedMB)
  const own = props.filter((p) => p.dominatedByHolder).reduce((a, p) => a + p.retainedMB, 0)
  holders.push({
    class: n,
    node: v,
    retainedMB: MB(retained[v]),
    sharedRemainderMB: +(MB(retained[v]) - own).toFixed(2),
    path: pathOf(v),
    props,
  })
}
holders.sort((a, b) => b.retainedMB - a.retainedMB)

const classes = []
for (let c = 0; c < C; c++)
  classes.push({
    class: classNames[c],
    count: cCount[c],
    selfMB: MB(cSelf[c]),
    retainedMB: MB(cRetained[c]),
  })
const bySelf = [...classes].sort((a, b) => b.selfMB - a.selfMB).slice(0, topN)
const byRetained = [...classes].sort((a, b) => b.retainedMB - a.retainedMB).slice(0, topN)

// ---- ownership attribution (shared strings/objects assigned once, by priority) ---------------------
// Candidate structures: every module/closure context variable whose target retains >= 1 MB or is a
// Map/Set with a big table, plus one level of properties of those targets (class instances and plain
// objects such as the redux state). Each candidate claims, in priority order, every not yet claimed
// node it reaches through strong edges (not through code, closures, contexts, hidden classes or
// prototypes, and not into another candidate). `reachable` is the same walk without claiming
// (overlap included).
const T_CONTEXT = edgeTypes.indexOf("context")
const T_PROPERTY = edgeTypes.indexOf("property")
const nameIdx = (n) => nodes[n * NF + nf.name]
const isContext = (n) => nameOf(n) === "system / Context"
const tableSelf = (n) => {
  // a Map/Set's hash table (edge "table")
  for (let e = firstEdge[n]; e < firstEdge[n + 1]; e++)
    if (eName(e) === "table") return selfSize[eTo(e)]
  return 0
}
const stopNode = (n) => {
  const t = NT(n)
  return (
    t === "code" || t === "closure" || t === "object shape" || isContext(n) || t === "synthetic"
  )
}
const stopEdge = (e) => {
  if (!usable(e)) return true
  const nm = eName(e)
  if (nm === "context" && eType(e) !== T_PROPERTY) return true // a closure's context (page.context is a property)
  return nm === "map" || nm === "__proto__" || nm === "constructor" || nm === "prototype"
}
const candidates = new Map() // node -> label
const bigOwn = (n) =>
  retained[n] >= 1048576 || ((nameOf(n) === "Map" || nameOf(n) === "Set") && tableSelf(n) >= 262144)
// (an object whose big properties are shared with another holder retains little itself)
const sizeOk = (n) => {
  if (bigOwn(n)) return true
  for (let e = firstEdge[n]; e < firstEdge[n + 1]; e++)
    if (eType(e) === T_PROPERTY && !stopEdge(e) && bigOwn(eTo(e))) return true
  return false
}
const PLAIN = new Set(["Object", "Map", "Set", "Array"])
function addCandidate(w, lbl, depth) {
  if (candidates.has(w)) return
  const cls = nameOf(w)
  // class instances are named by their class (LogFileDataStore.addresses wherever it is held)
  const base = PLAIN.has(cls) ? lbl : cls
  candidates.set(w, base)
  if (cls === "Map" || cls === "Set" || cls === "Array" || depth >= 2) return
  for (let f = firstEdge[w]; f < firstEdge[w + 1]; f++) {
    if (eType(f) !== T_PROPERTY || stopEdge(f)) continue
    const x = eTo(f)
    if (NT(x) !== "object" || candidates.has(x)) continue
    if (PLAIN.has(nameOf(x)) ? bigOwn(x) : sizeOk(x))
      addCandidate(x, `${base}.${eName(f)}`, PLAIN.has(nameOf(x)) ? depth + 1 : 1)
  }
}
for (let v = 0; v < N; v++) {
  if (!isContext(v)) continue
  for (let e = firstEdge[v]; e < firstEdge[v + 1]; e++) {
    if (eType(e) !== T_CONTEXT) continue
    const w = eTo(e)
    if (NT(w) !== "object" || !sizeOk(w)) continue
    addCandidate(w, eName(e), 0)
  }
}
const PRIORITY = [
  /^LogFileDataStore\.addresses$/,
  /^LogFileDataStore\.byType$/,
  /^LogFileDataStore\.parents$/,
  /^LogFileDataStore\.digests$/,
  /^LogFileDataStore\.owners$/,
  /^LogFileDataStore\./,
  /^LogFileDataStore$/,
  /^state\.pages$/,
  /^state\./,
  /^state$/,
]
const rank = (l) => {
  const k = PRIORITY.findIndex((r) => r.test(l))
  return k === -1 ? PRIORITY.length : k
}
const cand = [...candidates].sort(
  (a, b) => rank(a[1]) - rank(b[1]) || retained[b[0]] - retained[a[0]],
)
const owner = new Int32Array(N).fill(-1)
const stamp = new Uint32Array(N)
const bfsQ = new Uint32Array(N)
const owned = []
for (let c = 0; c < cand.length; c++) {
  const [root, lbl] = cand[c]
  let h = 0,
    t = 0,
    claimed = 0,
    claimedCount = 0,
    reach = 0,
    strBytes = 0
  const byClass = new Map()
  bfsQ[t++] = root
  stamp[root] = c + 1
  while (h < t) {
    const v = bfsQ[h++]
    reach += selfSize[v]
    if (owner[v] === -1) {
      owner[v] = c
      claimed += selfSize[v]
      claimedCount++
      const k = classKey(v)
      if (k.startsWith("(string") || k.startsWith("(sliced") || k.startsWith("(concat"))
        strBytes += selfSize[v]
      byClass.set(k, (byClass.get(k) ?? 0) + selfSize[v])
    }
    for (let e = firstEdge[v]; e < firstEdge[v + 1]; e++) {
      if (stopEdge(e)) continue
      const w = eTo(e)
      if (stamp[w] === c + 1 || stopNode(w) || (candidates.has(w) && w !== root)) continue
      stamp[w] = c + 1
      bfsQ[t++] = w
    }
  }
  owned.push({
    label: lbl,
    class: nameOf(root),
    retainedMB: MB(retained[root]),
    ownedMB: MB(claimed),
    ownedObjects: claimedCount,
    reachableMB: MB(reach),
    stringsMB: MB(strBytes),
    top: [...byClass]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, b]) => `${k} ${MB(b)}`)
      .join(", "),
  })
}
let unowned = 0
const unownedByClass = new Map()
for (let v = 0; v < N; v++)
  if (owner[v] === -1 && semi[v] !== UNSET) {
    unowned += selfSize[v]
    const k = classKey(v)
    unownedByClass.set(k, (unownedByClass.get(k) ?? 0) + selfSize[v])
  }
owned.sort((a, b) => b.ownedMB - a.ownedMB)
// where the unowned bytes hang: group by the last 3 edges of their shortest retaining path
const unownedPaths = new Map()
for (let v = 0; v < N; v++) {
  if (owner[v] !== -1 || semi[v] === UNSET || selfSize[v] === 0) continue
  const p = pathOf(v, 4)
    .split(" › ")
    .slice(-5, -1)
    .join(" › ")
    .replace(/\[\d+\]/g, "[n]")
    .replace(/ › \d+/g, " › n")
  unownedPaths.set(p, (unownedPaths.get(p) ?? 0) + selfSize[v])
}
log("ownership attribution")

// ---- strings by content ------------------------------------------------------------------------------
const strClasses = {}
for (let v = 0; v < N; v++) {
  const t = NT(v)
  if (t !== "string" && t !== "sliced string" && t !== "concatenated string") continue
  const s = nameOf(v)
  const k =
    t !== "string"
      ? `(${t})`
      : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)
        ? "uuid (node id)"
        : /^[0-9a-f]{32}$/.test(s)
          ? "hex32 (content digest)"
          : /^[0-9a-f]{16,64}$/.test(s)
            ? "hex (other hash)"
            : s.startsWith("/")
              ? "path"
              : s.length > 1000
                ? "long text (>1000 chars)"
                : "other"
  const c = (strClasses[k] ??= { count: 0, selfMB: 0, owners: {} })
  c.count++
  c.selfMB += selfSize[v] / 1048576
  const o = owner[v] === -1 ? "(none)" : cand[owner[v]][1]
  c.owners[o] = (c.owners[o] ?? 0) + selfSize[v] / 1048576
  c.samples ??= {}
  const sm = (c.samples[o] ??= [])
  if (sm.length < 3 && v % 97 === 0)
    sm.push(
      `${s.slice(0, 60)} (${selfSize[v]} B, ⟵ ${pathOf(v, 3).split(" › ").slice(-3).join(" › ")})`,
    )
}
for (const c of Object.values(strClasses)) {
  c.selfMB = +c.selfMB.toFixed(2)
  c.owners = Object.fromEntries(
    Object.entries(c.owners)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k, b]) => [k, +b.toFixed(2)]),
  )
}

const result = {
  owned,
  unownedMB: MB(unowned),
  unownedByClass: [...unownedByClass]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([k, b]) => ({ class: k, MB: MB(b) })),
  strings: strClasses,
  unownedPaths: [...unownedPaths]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([p, b]) => ({ path: p, MB: MB(b) })),
  file,
  fileMB: MB(size),
  nodes: N,
  edges: E,
  totalSelfMB: MB(totalSelf),
  reachableRetainedMB: MB(retained[0]),
  unreachableMB: MB(unreachableSize),
  bySelf,
  byRetained,
  tree,
  holders,
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(result, null, 1))
console.log(
  `\n${file}: ${result.fileMB} MB file, ${N} nodes, ${E} edges, heap ${result.totalSelfMB} MB (reachable ${result.reachableRetainedMB} MB)`,
)
console.log("\nTop classes by self size:")
for (const c of bySelf)
  console.log(
    `  ${String(c.selfMB).padStart(9)} MB self ${String(c.retainedMB).padStart(9)} MB ret ${String(c.count).padStart(10)}×  ${c.class}`,
  )
console.log("\nTop classes by retained size:")
for (const c of byRetained.slice(0, 25))
  console.log(
    `  ${String(c.retainedMB).padStart(9)} MB ret ${String(c.selfMB).padStart(9)} MB self ${String(c.count).padStart(10)}×  ${c.class}`,
  )
console.log(`\nDominator tree (>= ${treeMin / 1048576} MB):`)
for (const t of tree.slice(0, 250))
  console.log(
    `${String(t.retainedMB).padStart(9)} MB ${"· ".repeat(t.depth)}${t.what}   ⟵ ${t.path}`,
  )
console.log("\nHolders:")
for (const h of holders.slice(0, 20)) {
  console.log(
    `  ${h.class} ${h.retainedMB} MB (not under one property: ${h.sharedRemainderMB} MB)  ⟵ ${h.path}`,
  )
  for (const p of h.props.slice(0, 20))
    console.log(
      `      .${p.prop}: ${p.retainedMB} MB ${p.what}${p.dominatedByHolder ? "" : ` (dominated by ${p.idom})`}`,
    )
}
console.log("\nOwnership (shared nodes claimed once, by priority):")
for (const o of owned.filter((o) => o.ownedMB >= 0.5))
  console.log(
    `  ${String(o.ownedMB).padStart(9)} MB owned ${String(o.reachableMB).padStart(9)} MB reach ${String(o.retainedMB).padStart(9)} MB ret  ${o.label} [${o.class}] objs ${o.ownedObjects}: ${o.top}`,
  )
console.log(
  `  ${String(MB(unowned)).padStart(9)} MB not owned by a candidate: ${result.unownedByClass
    .slice(0, 8)
    .map((c) => `${c.class} ${c.MB}`)
    .join(", ")}`,
)
console.log("  unowned by retaining path (suffix):")
for (const [p, b] of [...unownedPaths].sort((a, b) => b[1] - a[1]).slice(0, 25))
  console.log(`    ${String(MB(b)).padStart(8)} MB  ${p}`)
console.log("\nStrings by content:")
for (const [k, c] of Object.entries(strClasses)) {
  console.log(
    `  ${String(c.selfMB).padStart(9)} MB ${String(c.count).padStart(9)}×  ${k}  owners: ${JSON.stringify(c.owners)}`,
  )
  for (const [o, sm] of Object.entries(c.samples ?? {}).filter(([o]) => o in c.owners))
    for (const x of sm) console.log(`        e.g. [${o}] ${x}`)
}
log("done")
