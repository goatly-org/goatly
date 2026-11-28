#!/usr/bin/env node
// Parity of the WASM incremental state (src/incremental.mjs, crates/lg-incremental) with the real
// TS implementation (packages/little-gatsby/dist build/incremental.js + build/state.js) on
// API-shaped data:
//   node bench/incremental-parity.mjs [--n 400000]
// Scenarios (spike-plan.json lg-incremental parityTests): (a) nothing changed, (b) 1 post edited,
// (c) 1 post deleted and 1 page-data file deleted, (d) a template query changed, (e) a page context
// changed; plus (f) nothing changed with the trusted manifest (sentinel) and (g) the schema changed.
// Compared: the dirty/clean sets (classifyPages), the pages to render (build/index.ts:684-702 loop),
// the deleted-page cleanup (index.ts:784-802), and image round-trip / partition byte stability.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { opt } from "./lib.mjs"
import {
  inc,
  openBuildState,
  paths,
  componentQueries,
  makeSite,
  makePublic,
  writeTsState,
  wasmBuild0,
  queryRecord,
  recordBatches,
  SCHEMA_HASH,
  SSR_HASH,
  TEMPLATES,
} from "./incremental-data.mjs"
import { WasmBuildState } from "../src/incremental.mjs"

const N = Number(opt("--n", 400000))
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-incremental-parity-"))
const publicDir = path.join(root, "public")
const cacheTs = path.join(root, "cache-ts")
const cacheWasm = path.join(root, "cache-wasm")
const cacheWasmP = path.join(root, "cache-wasm-p")

let failures = 0
let checks = 0
function check(name, ok, detail = "") {
  checks++
  if (!ok) failures++
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` – ${detail}` : ""}`)
}
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x))
const diff = (a, b) => [...a].filter((x) => !b.has(x)).slice(0, 5)

console.log(`site with ${N} pages …`)
let t = performance.now()
const site = await makeSite(N)
console.log(
  `  ${site.pages.length} pages, ${site.nodes.length} nodes (${((performance.now() - t) / 1000).toFixed(1)} s)`,
)
t = performance.now()
makePublic(site, publicDir)
await writeTsState(site, cacheTs, "single")
wasmBuild0(site, cacheWasm, publicDir, "single")
wasmBuild0(site, cacheWasmP, publicDir, "partitioned")
console.log(`  public/ + states written (${((performance.now() - t) / 1000).toFixed(1)} s)`)

/** a variant of the site: { site, changes, queries } */
function variant({ editPost, deletePost, query, context } = {}) {
  const v = {
    ...site,
    digests: site.digests,
    pages: site.pages,
    deps: site.deps,
    nodes: site.nodes,
    types: site.types,
  }
  const changes = new Map()
  let queries = componentQueries
  if (editPost !== undefined) {
    const id = site.deps[editPost][0][0]
    v.digests = new Map(site.digests)
    v.digests.set(id, "ffffffffffffffff")
    changes.set(id, ["ffffffffffffffff", "Post"])
  }
  if (deletePost !== undefined) {
    const id = site.deps[deletePost][0][0]
    v.pages = site.pages.filter((_, i) => i !== deletePost)
    v.deps = site.deps.filter((_, i) => i !== deletePost)
    v.nodes = site.nodes.filter((n) => n.id !== id)
    v.digests = new Map(site.digests)
    v.digests.delete(id)
    changes.set(id, null)
  }
  if (query)
    queries = { ...componentQueries, [TEMPLATES.tag]: `${componentQueries[TEMPLATES.tag]} # v2` }
  if (context !== undefined) {
    v.pages = site.pages.slice()
    v.pages[context] = {
      ...site.pages[context],
      context: { ...site.pages[context].context, variant: 2 },
    }
  }
  return { v, changes, queries }
}

/** the TS side of a build (real functions; the index.ts loops copied where they are inline) */
function tsBuild({ v, changes, queries }, schemaHash = SCHEMA_HASH) {
  const bs = openBuildState(cacheTs, "single")
  const previous = bs.readHtml()
  const previousQueries = bs.readQueries()
  const current = inc.currentNodeStates({
    base: previousQueries,
    restored: true,
    changes,
    store: { countNodes: () => v.nodes.length, iterateNodes: () => v.nodes },
  })
  const nextQueries = inc.createQueryState(schemaHash, current.states, current.count)
  const { dirty, clean, queryHashes } = inc.classifyPages({
    pages: v.pages,
    componentQueries: queries,
    previous: previousQueries,
    nodes: nextQueries.nodes,
    changed: current.changed,
    schemaHash,
    publicDir,
  })
  for (const page of clean) nextQueries.pages[page.path] = previousQueries.pages[page.path]
  const index = new Map(v.pages.map((p, i) => [p.path, i]))
  for (const page of dirty) {
    const [pagePath, r, n, c] = queryRecord(v, index.get(page.path))
    nextQueries.pages[pagePath] = { q: queryHashes.get(pagePath), r, n, c }
  }
  // build/index.ts:684-702 (the unchanged-page loop)
  const nextState = { ssrHash: "", pages: {} }
  const outdated = []
  for (const page of v.pages) {
    const digest = inc.htmlDigest(page, nextQueries.pages[page.path].r)
    nextState.pages[page.path] = digest
    if (
      previous?.ssrHash === SSR_HASH &&
      previous.pages[page.path] === digest &&
      fs.existsSync(paths.generateHtmlPath(publicDir, page.path)) &&
      fs.existsSync(paths.generatePageDataPath(publicDir, page.path))
    )
      continue
    outdated.push(page)
  }
  // build/index.ts:784-802 (deleted pages), collecting instead of removing
  const removed = new Set()
  if (previous) {
    const cur = new Set()
    for (const page of v.pages) {
      cur.add(paths.generateHtmlPath(publicDir, page.path))
      cur.add(paths.generatePageDataPath(publicDir, page.path))
    }
    for (const oldPath of Object.keys(previous.pages)) {
      if (nextState.pages[oldPath]) continue
      const htmlFile = paths.generateHtmlPath(publicDir, oldPath)
      const pageDataFile = paths.generatePageDataPath(publicDir, oldPath)
      if (!cur.has(htmlFile)) removed.add(`html:${oldPath}`)
      if (!cur.has(pageDataFile)) removed.add(`pd:${oldPath}`)
    }
  }
  return {
    dirty: new Set(dirty.map((p) => p.path)),
    render: new Set(outdated.map((p) => p.path)),
    removed,
  }
}

function wasmBuild(
  { v, changes, queries },
  { schemaHash = SCHEMA_HASH, manifest = "listing", cacheDir = cacheWasm, layout = "single" } = {},
) {
  const ws = new WasmBuildState()
  if (!ws.load(cacheDir, layout)) throw new Error("no wasm state")
  ws.begin(schemaHash)
  ws.applyNodeChanges(changes)
  ws.setPages(v.pages, queries)
  const cls = ws.classify(publicDir, { manifest })
  for (const b of recordBatches(v, cls.dirty)) ws.addRecords(b)
  const { render } = ws.toRender(SSR_HASH)
  const removed = new Set()
  for (const d of ws.deletedPaths()) {
    if (d.html) removed.add(`html:${d.path}`)
    if (d.pageData) removed.add(`pd:${d.path}`)
  }
  return {
    ws,
    cls,
    dirty: new Set(Array.from(cls.dirty, (i) => v.pages[i].path)),
    render: new Set(Array.from(render, (i) => v.pages[i].path)),
    removed,
  }
}

function compare(name, input, options) {
  const ts = tsBuild(input, options?.schemaHash)
  const w = wasmBuild(input, options)
  check(
    `${name}: dirty set`,
    sameSet(ts.dirty, w.dirty),
    `ts ${ts.dirty.size} wasm ${w.dirty.size} ${diff(ts.dirty, w.dirty)} ${diff(w.dirty, ts.dirty)}`,
  )
  check(
    `${name}: render set`,
    sameSet(ts.render, w.render),
    `ts ${ts.render.size} wasm ${w.render.size} ${diff(ts.render, w.render)} ${diff(w.render, ts.render)}`,
  )
  check(
    `${name}: deleted outputs`,
    sameSet(ts.removed, w.removed),
    `ts ${ts.removed.size} wasm ${w.removed.size}`,
  )
  return w
}

const firstPost = 3
// (a) nothing changed
const a = compare("(a) nothing changed", variant())
// image round trip: an unchanged build writes the same image (same generation tokens)
{
  const before = fs.readFileSync(path.join(cacheWasm, "lg-incremental/state.bin"))
  const out = path.join(root, "cache-roundtrip")
  a.ws.save(out, { generation: "gen-0", outputGeneration: "out-0" })
  const after = fs.readFileSync(path.join(out, "lg-incremental/state.bin"))
  check("image round trip (single): byte-identical", before.equals(after), `${before.length} bytes`)
}
// partitioned: the same files when nothing changed, few new ones after an edit
{
  const dir = path.join(cacheWasmP, "lg-incremental/state")
  const snapshot = () =>
    new Map(fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f))]))
  const before = snapshot()
  const pa = wasmBuild(variant(), { cacheDir: cacheWasmP, layout: "partitioned" })
  check("(a) partitioned: dirty 0, render 0", pa.dirty.size === 0 && pa.render.size === 0)
  const res = pa.ws.save(cacheWasmP, {
    layout: "partitioned",
    generation: "gen-0",
    outputGeneration: "out-0",
  })
  const after = snapshot()
  const same = before.size === after.size && [...before].every(([f, b]) => after.get(f)?.equals(b))
  check(
    "partitioned: byte-stable when nothing changed",
    same,
    `${after.size} files, ${res.written} written (head only)`,
  )
  const pb = wasmBuild(variant({ editPost: firstPost }), {
    cacheDir: cacheWasmP,
    layout: "partitioned",
  })
  const res2 = pb.ws.save(cacheWasmP, {
    layout: "partitioned",
    generation: "gen-1",
    outputGeneration: "out-1",
  })
  check(
    "partitioned: 1 post edited writes few chunks",
    res2.written <= 8,
    `${res2.written - 1} of ${res2.files - 1} chunks new`,
  )
  // and the partitioned state classifies like the single one
  const sb = wasmBuild(variant({ editPost: firstPost }))
  check(
    "partitioned load == single load (1 post edited)",
    sameSet(pb.dirty, sb.dirty) && sameSet(pb.render, sb.render),
  )
}
// (b) 1 post edited
compare("(b) 1 post edited", variant({ editPost: firstPost }))
compare("(b) 1 post edited [manifest: dirs]", variant({ editPost: firstPost }), {
  manifest: "dirs",
})
compare("(b) 1 post edited [manifest: stat]", variant({ editPost: firstPost }), {
  manifest: "stat",
})
// (c) 1 post deleted + 1 page-data file deleted
{
  const victim = paths.generatePageDataPath(publicDir, site.pages[firstPost + 10].path)
  fs.rmSync(victim)
  compare("(c) 1 post deleted + page-data file deleted", variant({ deletePost: firstPost }))
  compare(
    "(c) 1 post deleted + page-data file deleted [manifest: stat]",
    variant({ deletePost: firstPost }),
    { manifest: "stat" },
  )
  fs.writeFileSync(victim, "")
  // (the "dirs" manifest checks page directories: a deleted page-data directory is found)
  const victimDir = path.dirname(
    paths.generatePageDataPath(publicDir, site.pages[firstPost + 11].path),
  )
  fs.rmSync(victimDir, { recursive: true })
  compare(
    "(c') 1 post deleted + page-data dir deleted [manifest: dirs]",
    variant({ deletePost: firstPost }),
    { manifest: "dirs" },
  )
  fs.mkdirSync(victimDir)
  fs.writeFileSync(path.join(victimDir, "page-data.json"), "")
}
// (d) template query hash changed
compare("(d) tag template query changed", variant({ query: true }))
// (e) page context changed
compare("(e) page context changed", variant({ context: firstPost + 1 }))
// (f) trusted manifest (sentinel matches), nothing changed
{
  const w = wasmBuild(variant(), { manifest: "auto" })
  const wt = wasmBuild(variant(), { manifest: "trust" })
  check(
    "(f') trusted manifest: no queries, nothing rendered",
    wt.dirty.size === 0 && wt.render.size === 0,
  )
  check(
    "(f) sentinel matches (auto -> dirs): no queries, nothing rendered",
    w.cls.manifest === "dirs" && w.dirty.size === 0 && w.render.size === 0,
    w.cls.manifest,
  )
}
// (g) schema changed
compare("(g) schema changed", variant(), { schemaHash: "other" })

fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${checks - failures}/${checks} checks passed at n=${N}`)
process.exit(failures ? 1 : 0)
