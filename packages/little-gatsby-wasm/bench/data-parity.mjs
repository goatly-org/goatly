#!/usr/bin/env node
// Output parity of the WASM data side (LITTLE_GATSBY_WASM_DATA) against the JS query path, for every
// page of a benchmark-api-like site.
//
//   node bench/data-parity.mjs --site <dir> --api <url> --work <dir> [--modes off,on,verify]
//                              [--keep] [--json <file>] [--max-diffs 10]
//
// --site   the site (gatsby-config.mjs, gatsby-node.mjs, src/, node_modules) – copied, never built
//          in place
// --api    API_URL of a running api-server.mjs (builds use API_SYNC=full)
// --work   where the copies are built: <work>/<mode>/ (emptied first unless --keep)
// --api-concurrency  API_CONCURRENCY of the builds (default 1: the nodes are created in the same order
//          in every build, so posts with the same date sort the same way – with concurrent fetches
//          the order of ties differs from build to build, in the JS path as well)
//
// Runs a cold build per mode (off: JS only; on: LITTLE_GATSBY_WASM_DATA=1; verify: both paths run in
// every worker and each page is compared in process), then compares, for every page of the off
// build's .cache/data/query-state.json, byte for byte:
//   - public/page-data/<page>/page-data.json (its "result" is the page's resultJson), and
//   - the query record: r (the hash of resultJson), n (node ids), c (connection types).
// Counts are reported per template (componentChunkName), with the first differences. The on build's
// "wasm-data: N pages in WASM" line says how many pages WASM answered (a parity run where WASM ran no
// page proves nothing: the exit code is 1 then, too). Exit 0 when all pages are identical.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1]
}
const flag = (name) => args.includes(name)
const site = path.resolve(option("--site", ""))
const api = option("--api")
const work = path.resolve(option("--work", ""))
const modes = option("--modes", "off,on,verify").split(",")
const maxDiffs = Number(option("--max-diffs", 10))
const jsonOut = option("--json")
const apiConcurrency = option("--api-concurrency", "1")
if (!option("--site") || !api || !option("--work") || !modes.includes("off"))
  throw new Error("usage: data-parity.mjs --site <dir> --api <url> --work <dir> [--modes off,...]")
const bin = path.resolve(import.meta.dirname, "../../little-gatsby/bin/little-gatsby.js")

/** a copy of the site's sources in <work>/<mode> (node_modules linked) */
function prepare(mode) {
  const dir = path.join(work, mode)
  if (!flag("--keep")) fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  for (const entry of fs.readdirSync(site)) {
    if ([".cache", "public", "data", "node_modules", "bench-logs"].includes(entry)) continue
    if (entry.endsWith(".log")) continue
    fs.cpSync(path.join(site, entry), path.join(dir, entry), { recursive: true })
  }
  const modules = path.join(dir, "node_modules")
  if (!fs.existsSync(modules))
    fs.symlinkSync(fs.realpathSync(path.join(site, "node_modules")), modules)
  return dir
}

function build(mode) {
  const dir = prepare(mode)
  const env = { ...process.env, API_SYNC: "full", API_URL: api, API_CONCURRENCY: apiConcurrency }
  delete env.LITTLE_GATSBY_WASM_DATA
  delete env.LITTLE_GATSBY_WASM_DATA_STRICT
  if (mode === "on") env.LITTLE_GATSBY_WASM_DATA = "1"
  if (mode === "verify") env.LITTLE_GATSBY_WASM_DATA = "verify"
  const start = performance.now()
  const res = spawnSync(process.execPath, [bin, "build", "--verbose"], {
    cwd: dir,
    env,
    encoding: "utf8",
    maxBuffer: 1 << 30,
  })
  const ms = performance.now() - start
  const log = `${res.stdout}\n${res.stderr}`
  fs.writeFileSync(path.join(work, `${mode}.log`), log)
  const wasmLine = log.match(/wasm-data: \d+ pages in WASM[^\n]*/)?.[0]
  const notUsed = log.match(
    /(wasm-data: not used[^\n]*|LITTLE_GATSBY_WASM_DATA is ignored[^\n]*)/,
  )?.[0]
  const rejected = [...log.matchAll(/wasm-data: (?!store|\d+ pages)[^\n]*/g)].map((m) => m[0])
  const r = {
    mode,
    dir,
    exit: res.status,
    seconds: +(ms / 1000).toFixed(1),
    wasmLine,
    wasmPages: wasmLine ? Number(wasmLine.match(/(\d+) pages/)[1]) : 0,
    fallbacks: wasmLine ? Number(wasmLine.match(/(\d+) fallbacks/)[1]) : 0,
    mismatches: ((m) => (m ? Number(m[1]) : undefined))(wasmLine?.match(/(\d+) mismatches/)),
    notUsed,
    rejected,
  }
  console.log(
    `${mode}: exit ${r.exit}, ${r.seconds}s${wasmLine ? `, ${wasmLine}` : ""}${notUsed ? `, ${notUsed}` : ""}`,
  )
  if (res.status !== 0) console.log(log.split("\n").slice(-30).join("\n"))
  return r
}

function pageDataFile(dir, pagePath) {
  const fixed = pagePath === "/" ? "index" : pagePath.replace(/^\/|\/$/g, "")
  return path.join(dir, "public", "page-data", fixed, "page-data.json")
}

const readState = (dir) =>
  JSON.parse(fs.readFileSync(path.join(dir, ".cache", "data", "query-state.json"), "utf8"))

/** the first byte offset where a and b differ, with some context */
function firstDifference(a, b) {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const from = Math.max(0, i - 80)
  return { offset: i, js: a.slice(from, i + 120), wasm: b.slice(from, i + 120) }
}

function compare(base, other) {
  const a = readState(base.dir)
  const b = readState(other.dir)
  const templates = {}
  const diffs = []
  let pages = 0
  let differing = 0
  for (const [pagePath, x] of Object.entries(a.pages)) {
    pages++
    const fa = pageDataFile(base.dir, pagePath)
    const fb = pageDataFile(other.dir, pagePath)
    const ja = fs.existsSync(fa) ? fs.readFileSync(fa, "utf8") : undefined
    const jb = fs.existsSync(fb) ? fs.readFileSync(fb, "utf8") : undefined
    const template = (ja ?? jb)?.match(/"componentChunkName":"([^"]*)"/)?.[1] ?? "(no page data)"
    const t = (templates[template] ??= { pages: 0, identical: 0, differ: 0 })
    t.pages++
    const y = b.pages[pagePath]
    const problems = []
    if (!y) problems.push("missing query record")
    else {
      if (x.r !== y.r) problems.push(`r ${x.r} != ${y.r}`)
      if (JSON.stringify(x.n) !== JSON.stringify(y.n)) problems.push("n")
      if (JSON.stringify(x.c) !== JSON.stringify(y.c)) problems.push("c")
    }
    if (ja !== jb) problems.push("page-data.json")
    if (!problems.length) {
      t.identical++
      continue
    }
    t.differ++
    differing++
    if (diffs.length < maxDiffs) {
      const d = { page: pagePath, template, problems }
      if (ja !== undefined && jb !== undefined && ja !== jb) d.pageData = firstDifference(ja, jb)
      if (y && JSON.stringify(x.n) !== JSON.stringify(y.n)) {
        const sa = new Set(x.n ?? [])
        const sb = new Set(y.n ?? [])
        d.n = {
          js: x.n?.length,
          wasm: y.n?.length,
          onlyJs: [...sa].filter((v) => !sb.has(v)).slice(0, 5),
          onlyWasm: [...sb].filter((v) => !sa.has(v)).slice(0, 5),
        }
      }
      if (y && JSON.stringify(x.c) !== JSON.stringify(y.c)) d.c = { js: x.c, wasm: y.c }
      diffs.push(d)
    }
  }
  const extra = Object.keys(b.pages).filter((p) => !(p in a.pages))
  // static query results and everything else under page-data (app-data.json carries a build hash)
  const sqDir = (dir) => path.join(dir, "public", "page-data", "sq", "d")
  let sqDiffer = 0
  let sqCount = 0
  if (fs.existsSync(sqDir(base.dir)))
    for (const f of fs.readdirSync(sqDir(base.dir))) {
      sqCount++
      const fb = path.join(sqDir(other.dir), f)
      if (
        !fs.existsSync(fb) ||
        fs.readFileSync(path.join(sqDir(base.dir), f), "utf8") !== fs.readFileSync(fb, "utf8")
      )
        sqDiffer++
    }
  return {
    against: other.mode,
    pages,
    differing,
    extraPages: extra.length,
    staticQueries: { files: sqCount, differ: sqDiffer },
    templates,
    diffs,
  }
}

/** diff -rq of public/ without assets/ */
function diffPublic(base, other) {
  const res = spawnSync(
    "diff",
    ["-rq", "-x", "assets", path.join(base.dir, "public"), path.join(other.dir, "public")],
    { encoding: "utf8", maxBuffer: 1 << 30 },
  )
  const lines = res.stdout.split("\n").filter(Boolean)
  return { differ: lines.length, first: lines.slice(0, 10) }
}

fs.mkdirSync(work, { recursive: true })
const builds = {}
for (const mode of modes) builds[mode] = build(mode)
const report = { site, builds, comparisons: [] }
// (a build may fail – data with query errors – as long as every mode fails the same way)
let ok = Object.values(builds).every((b) => b.exit === builds.off.exit)
/** the query errors of a build's log, sorted ("error Error running page query for ..." + message) */
const queryErrors = (mode) =>
  [
    ...fs
      .readFileSync(path.join(work, `${mode}.log`), "utf8")
      .matchAll(
        /^error Error running page query for "([^"]*)":\n((?:(?!error |success |info |warn ).*\n)*)/gm,
      ),
  ]
    .map((m) => `${m[1]}: ${m[2].trim()}`)
    .sort()
for (const mode of modes) {
  if (mode === "off") continue
  if (builds[mode].exit !== builds.off.exit) ok = false
  if (builds[mode].exit !== 0 || builds.off.exit !== 0) {
    // a failed build: the same number of failed queries, and the same message for each page whose
    // error both logs print (a build prints the first 20 errors, in the order the workers finish)
    const failed = (m) =>
      Number(
        fs
          .readFileSync(path.join(work, `${m}.log`), "utf8")
          .match(/Failed to run (\d+) quer/)?.[1] ?? 0,
      )
    const a = new Map(queryErrors("off").map((e) => [e.slice(0, e.indexOf(": ")), e]))
    const b = new Map(queryErrors(mode).map((e) => [e.slice(0, e.indexOf(": ")), e]))
    const both = [...a.keys()].filter((k) => b.has(k))
    const differ = both.filter((k) => a.get(k) !== b.get(k))
    const same = failed("off") === failed(mode) && !differ.length
    if (!same) ok = false
    report.comparisons.push({
      against: mode,
      failedQueries: { off: failed("off"), [mode]: failed(mode) },
      printedErrorsCompared: both.length,
      printedErrorsDiffer: differ.length,
    })
    console.log(
      `\noff vs ${mode}: build failed; failed queries ${failed("off")} vs ${failed(mode)}, ${both.length} printed errors of the same pages compared, ${differ.length} differ`,
    )
    for (const k of differ.slice(0, maxDiffs))
      console.log(`  off: ${a.get(k)}\n  ${mode}: ${b.get(k)}`)
    if (builds[mode].mismatches) ok = false
    continue
  }
  const cmp = compare(builds.off, builds[mode])
  cmp.publicDiff = diffPublic(builds.off, builds[mode])
  report.comparisons.push(cmp)
  console.log(
    `\noff vs ${mode}: ${cmp.pages} pages, ${cmp.differing} differ, ${cmp.extraPages} extra, static queries ${cmp.staticQueries.differ}/${cmp.staticQueries.files} differ, public/ (no assets) ${cmp.publicDiff.differ} files differ`,
  )
  for (const [t, c] of Object.entries(cmp.templates))
    console.log(`  ${t}: ${c.pages} pages, ${c.identical} identical, ${c.differ} differ`)
  for (const d of cmp.diffs) console.log("  diff:", JSON.stringify(d))
  for (const l of cmp.publicDiff.first) console.log("  public:", l)
  if (cmp.differing || cmp.extraPages || cmp.staticQueries.differ || cmp.publicDiff.differ)
    ok = false
  if (builds[mode].wasmPages === 0) {
    console.log(`  ${mode}: WASM answered no page – nothing was compared`)
    ok = false
  }
  if (builds[mode].mismatches) ok = false
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2))
console.log(ok ? "\nparity: OK" : "\nparity: DIFFERENCES")
process.exit(ok ? 0 : 1)
