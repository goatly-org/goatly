#!/usr/bin/env node
// Edge-case parity of the WASM incremental state (src/incremental.mjs) with the real TS
// implementation (packages/little-gatsby/dist build/incremental.js + build/state.js) over a CHAIN
// of builds (each build loads the state the previous one saved):
//   node bench/incremental-edge.mjs
// Small handcrafted API-shaped site with: unicode paths, "/a" next to "/a/", "/", "/404.html",
// a matchPath page, undefined / Set / Map / bigint contexts, a page with > 200 node dependencies
// (MAX_NODE_DEPENDENCIES collapse) incl. ids of missing nodes, the "*" connection, node ids like
// "__proto__"/"constructor"/uppercase UUIDs, a node type change, a missing dependency created,
// deleted nodes and pages, a deleted page-data file, a failed build (pending state), the
// currentNodeStates full-listing fallback after incomplete changes, a weird path ("/odd//") that
// replaces "/odd", and a build without pages.
// Compared per build: dirty set, render set (WASM may add pages with weird paths: always dirty and
// rendered, conservative), deleted outputs (exact).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { inc, openBuildState, paths, QueryDependencies } from "./incremental-data.mjs"
import { WasmBuildState, RecordEncoder } from "../src/incremental.mjs"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-incremental-edge-"))
const publicDir = path.join(root, "public")
const cacheTs = path.join(root, "cache-ts")
const cacheWasm = path.join(root, "cache-wasm")
fs.mkdirSync(path.join(cacheTs, "data"), { recursive: true })
fs.mkdirSync(publicDir, { recursive: true })
const SSR = "ssr-1"
const SCHEMA = "schema-1"

let checks = 0
let failures = 0
function check(name, ok, detail = "") {
  checks++
  if (!ok) failures++
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` – ${detail}` : ""}`)
}
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x))
const minus = (a, b) => [...a].filter((x) => !b.has(x))

// ---- the site ----------------------------------------------------------------------------------
const T = {
  post: "/site/src/templates/post.js",
  list: "/site/src/templates/list.js",
  other: "/site/src/pages/other.js",
}
const queries = {
  [T.post]: "query P($id: String!) { post(id: { eq: $id }) { title } }",
  [T.list]: "query L { allPost { nodes { id } } }",
}
const node = (id, type, content) => ({
  id,
  parent: null,
  children: [],
  internal: { type, contentDigest: content },
})
const page = (p, comp, context, extra = {}) => ({
  path: p,
  component: comp,
  componentPath: comp,
  componentChunkName: paths.generateComponentChunkName(comp, "/site"),
  context,
  matchPath: undefined,
  ...extra,
})
const UPPER = "ABCDEF01-2345-6789-ABCD-EF0123456789"
const lower = (i) => `${String(i).padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`

function initialSite() {
  const nodes = new Map()
  for (let i = 0; i < 300; i++) nodes.set(lower(i), node(lower(i), "Post", `c${i}`))
  for (const id of ["__proto__", "constructor", UPPER, "Site"])
    nodes.set(id, node(id, id === "Site" ? "Site" : "Other", `x-${id}`))
  const pages = []
  const deps = new Map()
  const add = (pg, n = [], c = []) => {
    pages.push(pg)
    deps.set(pg.path, [n, c])
  }
  add(page("/", T.list, { skip: 0, limit: 20 }), [], ["Post"])
  for (let i = 0; i < 10; i++)
    add(page(`/posts/p-${i}/`, T.post, { id: lower(i) }), [lower(i), lower((i + 37) % 300)])
  add(page("/posts/ümlaut-日本-🚀/", T.post, { id: lower(20) }), [lower(20)])
  add(page("/a", T.post, { id: lower(21) }), [lower(21)])
  add(page("/a/", T.post, { id: lower(22) }), [lower(22)])
  add(page("/404.html", T.other, undefined))
  add(
    page(
      "/app/",
      T.other,
      { s: new Set(["x", "y"]), m: new Map([["k", 1]]), b: 10n },
      { matchPath: "/app/*" },
    ),
  )
  const big = []
  for (let i = 0; i < 250; i++) big.push(lower(i))
  add(page("/big/", T.other, { big: true }), [...big, "ghost-1", "ghost-2", "Site"])
  add(page("/all/", T.other, { all: true }), [], ["*"])
  add(page("/proto/", T.other, {}), ["__proto__", "constructor", UPPER])
  add(page("/missing/", T.other, {}), ["does-not-exist-yet"])
  add(page("/odd", T.other, { odd: 1 }), [lower(30)])
  // (a context larger than the 1 MiB scratch region: its own batch)
  add(page("/huge/", T.other, { blob: "é".repeat(700_000) }), [lower(31)])
  return { nodes, pages, deps, queries: { ...queries } }
}

const digestOf = (site, id) => (site.nodes.get(id) ? inc.nodeDigest(site.nodes.get(id)) : "-")
function record(site, pg) {
  const [n, c] = site.deps.get(pg.path)
  const d = new QueryDependencies()
  for (const id of n) d.addNode(id)
  for (const x of c) d.addConnection(x)
  const s = inc.serializeDependencies(d, (id) => site.nodes.get(id)?.internal.type)
  const r = inc.hashString(
    `${pg.path}|${n.map((id) => digestOf(site, id)).join(",")}|${JSON.stringify(pg.context ?? null, (_k, v) => (typeof v === "bigint" ? `${v}` : v instanceof Set || v instanceof Map ? [...v] : v))}`,
  )
  return [pg.path, r, s.n, s.c]
}
const nodeChanges = (before, after) => {
  const ch = new Map()
  for (const [id, n] of after) {
    const b = before?.get(id)
    const st = [inc.nodeDigest(n), n.internal.type]
    if (!b || inc.nodeDigest(b) !== st[0] || b.internal.type !== st[1]) ch.set(id, st)
  }
  if (before) for (const id of before.keys()) if (!after.has(id)) ch.set(id, null)
  return ch
}

// ---- one build on both sides ---------------------------------------------------------------------
function tsBuild(site, changes, { fail = false } = {}) {
  const bs = openBuildState(cacheTs, "single")
  const previous = bs.readHtml()
  const previousQueries = bs.readQueries()
  // (build/index.ts: the previous digests are the base only when its generation matches the
  // restored nodes; the pending state of a failed build has none)
  const current = inc.currentNodeStates({
    base: previousQueries?.generation !== undefined ? previousQueries : null,
    restored: !!previousQueries,
    changes,
    store: { countNodes: () => site.nodes.size, iterateNodes: () => site.nodes.values() },
  })
  const nextQueries = inc.createQueryState(SCHEMA, current.states, current.count)
  const { dirty, clean, queryHashes } = inc.classifyPages({
    pages: site.pages,
    componentQueries: site.queries,
    previous: previousQueries,
    nodes: nextQueries.nodes,
    changed: current.changed,
    schemaHash: SCHEMA,
    publicDir,
  })
  for (const pg of clean) nextQueries.pages[pg.path] = previousQueries.pages[pg.path]
  // build/index.ts:437-443 (pending)
  bs.markHtmlPending(
    previous,
    site.pages.map((p) => p.path),
  )
  if (previousQueries && dirty.length) {
    const pending = { ...nextQueries, pages: { ...previousQueries.pages } }
    for (const pg of dirty) delete pending.pages[pg.path]
    fs.writeFileSync(path.join(cacheTs, "data/query-state.json"), JSON.stringify(pending))
  }
  if (fail) return { dirty: new Set(dirty.map((p) => p.path)) }
  for (const pg of dirty) {
    const [p, r, n, c] = record(site, pg)
    nextQueries.pages[p] = { q: queryHashes.get(p), r, n, c }
  }
  // build/index.ts:684-702
  const nextState = { ssrHash: SSR, pages: {} }
  const outdated = []
  for (const pg of site.pages) {
    const digest = inc.htmlDigest(pg, nextQueries.pages[pg.path].r)
    nextState.pages[pg.path] = digest
    if (
      previous?.ssrHash === SSR &&
      previous.pages[pg.path] === digest &&
      fs.existsSync(paths.generateHtmlPath(publicDir, pg.path)) &&
      fs.existsSync(paths.generatePageDataPath(publicDir, pg.path))
    )
      continue
    outdated.push(pg)
  }
  // build/index.ts:784-802, collected
  const removed = new Set()
  if (previous) {
    const cur = new Set()
    for (const pg of site.pages) {
      cur.add(paths.generateHtmlPath(publicDir, pg.path))
      cur.add(paths.generatePageDataPath(publicDir, pg.path))
    }
    for (const oldPath of Object.keys(previous.pages)) {
      if (nextState.pages[oldPath]) continue
      if (!cur.has(paths.generateHtmlPath(publicDir, oldPath))) removed.add(`html:${oldPath}`)
      if (!cur.has(paths.generatePageDataPath(publicDir, oldPath))) removed.add(`pd:${oldPath}`)
    }
  }
  const commit = () => {
    for (const pg of outdated)
      for (const f of [
        paths.generateHtmlPath(publicDir, pg.path),
        paths.generatePageDataPath(publicDir, pg.path),
      ]) {
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, "")
      }
    for (const r of removed) {
      const [kind, p] = [r.slice(0, r.indexOf(":")), r.slice(r.indexOf(":") + 1)]
      fs.rmSync(
        kind === "html"
          ? paths.generateHtmlPath(publicDir, p)
          : paths.generatePageDataPath(publicDir, p),
        { force: true },
      )
    }
    bs.writeHtml(nextState)
    fs.writeFileSync(
      path.join(cacheTs, "data/query-state.json"),
      JSON.stringify({ ...nextQueries, generation: "g" }),
    )
  }
  return {
    dirty: new Set(dirty.map((p) => p.path)),
    render: new Set(outdated.map((p) => p.path)),
    removed,
    commit,
  }
}

function wasmBuild(site, changes, { manifest, fail = false, full = false } = {}) {
  const ws = new WasmBuildState()
  ws.load(cacheWasm)
  ws.begin(SCHEMA)
  let { count } = ws.applyNodeChanges(changes)
  // currentNodeStates: all nodes are compared when the count does not match the store's
  if (full || count !== site.nodes.size) {
    const all = new Map()
    for (const [id, n] of site.nodes) all.set(id, [inc.nodeDigest(n), n.internal.type])
    count = ws.applyNodeChanges(all, { full: true }).count
  }
  ws.setPages(site.pages, site.queries)
  const cls = ws.classify(publicDir, { manifest })
  const dirty = new Set(Array.from(cls.dirty, (i) => site.pages[i].path))
  if (fail) {
    ws.save(cacheWasm, { pending: true, generation: "g" })
    return { dirty, count }
  }
  const enc = new RecordEncoder()
  for (const i of cls.dirty) {
    const [, r, n, c] = record(site, site.pages[i])
    enc.add(i, r, n, c)
  }
  ws.addRecords(enc.take())
  const { render } = ws.toRender(SSR)
  const removed = new Set()
  for (const d of ws.deletedPaths()) {
    if (d.html) removed.add(`html:${d.path}`)
    if (d.pageData) removed.add(`pd:${d.path}`)
  }
  ws.save(cacheWasm, { generation: "g", outputGeneration: "o" })
  return { dirty, render: new Set(Array.from(render, (i) => site.pages[i].path)), removed, count }
}

const weird = (p) => /\/\/|\/\.\.?(\/|$)|\\/.test(p) || /\.html\/$/.test(p)
let prevNodes = null
function step(
  name,
  site,
  { changes, fail = false, full = false, manifests = ["stat", "listing"] } = {},
) {
  const ch = changes ?? nodeChanges(prevNodes, site.nodes)
  // the WASM side runs first for every manifest but the last on a copy of its cache (same input)
  const snap = path.join(root, "snap")
  for (let m = 0; m < manifests.length; m++) {
    const last = m === manifests.length - 1
    if (!last) {
      fs.rmSync(snap, { recursive: true, force: true })
      fs.cpSync(cacheWasm, snap, { recursive: true })
    }
    const w = wasmBuild(site, ch, { manifest: manifests[m], fail, full })
    if (!last) {
      fs.rmSync(cacheWasm, { recursive: true, force: true })
      fs.cpSync(snap, cacheWasm, { recursive: true })
    }
    w.name = manifests[m]
    ;(step.ws ??= []).push(w)
  }
  const ts = tsBuild(site, ch, { fail })
  for (const w of step.ws) {
    const tag = `${name} [${w.name}]`
    const extraD = minus(w.dirty, ts.dirty)
    check(
      `${tag}: dirty set`,
      minus(ts.dirty, w.dirty).length === 0 && extraD.every(weird),
      `ts ${ts.dirty.size} wasm ${w.dirty.size} missing ${minus(ts.dirty, w.dirty).slice(0, 4)} extra ${extraD.slice(0, 4)}`,
    )
    if (fail) continue
    const extraR = minus(w.render, ts.render)
    check(
      `${tag}: render set`,
      minus(ts.render, w.render).length === 0 && extraR.every(weird),
      `ts ${ts.render.size} wasm ${w.render.size} missing ${minus(ts.render, w.render).slice(0, 4)} extra ${extraR.slice(0, 4)}`,
    )
    check(
      `${tag}: deleted outputs`,
      sameSet(ts.removed, w.removed),
      `ts ${[...ts.removed]} | wasm ${[...w.removed]}`,
    )
  }
  step.ws = []
  if (!fail) ts.commit()
  prevNodes = new Map(site.nodes)
  return ts
}

// ---- the chain -----------------------------------------------------------------------------------
let site = initialSite()
step("1 cold", site, { manifests: ["stat"] })
step("2 nothing changed", site, { manifests: ["stat", "listing", "dirs", "auto"] })
{
  // 3: unicode page's node edited, a post node + its page deleted, "/a" gone ("/a/" stays: same
  // output files, nothing removed), one page-data file of a clean page deleted
  site = {
    ...site,
    nodes: new Map(site.nodes),
    pages: site.pages.filter((p) => p.path !== "/posts/p-3/" && p.path !== "/a"),
  }
  site.nodes.set(lower(20), node(lower(20), "Post", "edited"))
  site.nodes.delete(lower(3))
  fs.rmSync(paths.generatePageDataPath(publicDir, "/posts/p-5/"))
  step("3 edit + delete + page-data file gone", site)
}
{
  // 4: a node changes its type, a missing dependency of /big/ is created, a Set context changes
  site = { ...site, nodes: new Map(site.nodes), pages: site.pages.slice() }
  site.nodes.set(UPPER, node(UPPER, "Post", `x-${UPPER}`))
  site.nodes.set("ghost-1", node("ghost-1", "Other", "g"))
  const i = site.pages.findIndex((p) => p.path === "/app/")
  site.pages[i] = {
    ...site.pages[i],
    context: { ...site.pages[i].context, s: new Set(["x", "y", "z"]) },
  }
  step("4 type change + missing dep created + Set context", site)
}
{
  // 5: a build that fails after the pending state was written (a post edited, a page added),
  // then 6: the same input again
  site = {
    ...site,
    nodes: new Map(site.nodes),
    pages: [...site.pages, page("/new/", T.other, { n: 1 })],
  }
  site.deps.set("/new/", [[lower(40)], []])
  site.nodes.set(lower(7), node(lower(7), "Post", "edited-7"))
  step("5 failed build (pending)", site, { fail: true })
  // (no generation in the pending state: TS compares all nodes, WASM gets the full listing)
  step("6 after the failed build", site, { changes: new Map(), full: true })
}
{
  // 7: incomplete changes (count mismatch: the full-listing fallback) – an edit that is in the
  // change log plus a deletion that is not
  site = { ...site, nodes: new Map(site.nodes) }
  site.nodes.set(lower(8), node(lower(8), "Post", "edited-8"))
  site.nodes.delete(lower(9))
  const ch = new Map([[lower(8), [inc.nodeDigest(site.nodes.get(lower(8))), "Post"]]])
  step("7 incomplete changes -> full listing", site, { changes: ch })
}
{
  // 8: "/odd" replaced by "/odd//" (a weird path writing the same files): nothing to delete
  site = {
    ...site,
    pages: site.pages.map((p) => (p.path === "/odd" ? { ...p, path: "/odd//" } : p)),
  }
  site.deps.set("/odd//", site.deps.get("/odd"))
  step("8 weird path replaces /odd", site)
}
step("9 no pages", { ...site, pages: [] })
step("10 pages back", site)

fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${checks - failures}/${checks} edge checks passed`)
process.exit(failures ? 1 : 0)
