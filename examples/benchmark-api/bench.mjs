#!/usr/bin/env node
// Runs the benchmark scenarios on the Markdown site (../benchmark) and on this API site, and prints
// the results as Markdown tables (Linux only, like measure.mjs):
//
//   node bench.mjs [--posts 20000] [--sites markdown,api,api-delta] [--runtime node|bun]
//                  [--runs 1] [--datastore memory|lmdb|sqlite] [--json results.json]
//
//   --posts      generate this many posts for both sites first (default: use the existing ones)
//   --sites      markdown: gatsby-source-filesystem + gatsby-transformer-remark (FAST_HASH=1)
//                api: this site, every post fetched on every build (API_SYNC=full)
//                api-delta: this site, only changed posts fetched on warm builds (API_SYNC=delta)
//   --runs       repeat every scenario and report the median
//
// Per site: a cold build (empty .cache and public), a warm build with nothing changed, a warm build
// after editing one post, and a warm build after editing the post template. The edits are undone
// at the end. The API server runs in its own process, outside the measured process tree.
// Build logs are written to ./bench-logs. .cache and public may be mount points (e.g. tmpfs): they
// are emptied, not deleted.
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1]
}
const posts = opt("--posts")
const sites = opt("--sites", "markdown,api,api-delta").split(",")
const runtime = opt("--runtime", "node")
const runs = Number(opt("--runs", 1))
const datastore = opt("--datastore")
const jsonOut = opt("--json")

const here = import.meta.dirname
const markdownDir = path.join(here, "../benchmark")
const bin = path.join(here, "../../packages/little-gatsby/bin/little-gatsby.js")
const measure = path.join(markdownDir, "measure.mjs")
const logDir = path.join(here, "bench-logs")
const apiPort = Number(process.env.PORT ?? 4100)
const apiUrl = `http://127.0.0.1:${apiPort}`

const siteDefs = {
  markdown: { label: "Markdown", dir: markdownDir, env: { FAST_HASH: "1" } },
  api: { label: "API (full sync)", dir: here, env: { API_SYNC: "full", API_URL: apiUrl } },
  "api-delta": {
    label: "API (delta sync)",
    dir: here,
    env: { API_SYNC: "delta", API_URL: apiUrl },
  },
}
for (const site of sites) if (!siteDefs[site]) throw new Error(`unknown site "${site}"`)
const scenarios = [
  ["cold", "**Cold build** (no `.cache`, `public`)"],
  ["warm", "**Warm build**, nothing changed"],
  ["post", "**Warm build**, one post edited"],
  ["template", "**Warm build**, post template edited (code change)"],
]

function run(cmd, cmdArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { stdio: "inherit", ...options })
    child.on("error", reject)
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${cmdArgs.join(" ")}: exit code ${code}`)),
    )
  })
}

// ---- data ----------------------------------------------------------------------------------------
if (posts) {
  if (sites.includes("markdown")) await run("node", ["generate.mjs", posts], { cwd: markdownDir })
  if (sites.some((s) => s.startsWith("api")))
    await run("node", ["generate.mjs", posts], { cwd: here })
}
const markdownCount = () => fs.readdirSync(path.join(markdownDir, "content")).length
const apiCount = () => {
  const data = fs.readFileSync(path.join(here, "data/posts.jsonl"))
  let lines = 0
  for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, i + 1)) lines++
  return lines
}
const counts = new Set([
  ...(sites.includes("markdown") ? [markdownCount()] : []),
  ...(sites.some((s) => s.startsWith("api")) ? [apiCount()] : []),
])
if (counts.size !== 1)
  throw new Error(`The sites have different numbers of posts (${[...counts]}): use --posts <n>`)
const count = [...counts][0]
const editedPost = Math.floor(count / 2)

// ---- API server ----------------------------------------------------------------------------------
let api
async function startApi() {
  api = spawn(process.execPath, [path.join(here, "api-server.mjs")], {
    env: { ...process.env, PORT: String(apiPort) },
    stdio: ["ignore", "pipe", "inherit"],
  })
  await new Promise((resolve, reject) => {
    let out = ""
    api.stdout.on("data", (chunk) => {
      out += chunk
      if (out.includes("api: ready")) resolve()
    })
    api.on("exit", (code) => reject(new Error(`api-server.mjs exited (${code}): ${out}`)))
  })
}
async function apiRequest(method, pathname, body) {
  const res = await fetch(apiUrl + pathname, { method, body: body && JSON.stringify(body) })
  if (!res.ok) throw new Error(`${method} ${pathname}: HTTP ${res.status} ${await res.text()}`)
  return res.json()
}

// ---- edits (undone in restore()) -----------------------------------------------------------------
const undo = []
async function editPost(site) {
  if (site === "markdown") {
    const file = path.join(markdownDir, "content", `post-${editedPost}.md`)
    const original = fs.readFileSync(file, "utf8")
    fs.writeFileSync(file, `${original}\nAn edited paragraph.\n`)
    undo.push(() => fs.writeFileSync(file, original))
  } else {
    const { body } = await apiRequest("GET", `/posts/${editedPost}`)
    await apiRequest("PATCH", `/posts/${editedPost}`, {
      body: `${body}\n<p>An edited paragraph.</p>`,
    })
    undo.push(() => apiRequest("PATCH", `/posts/${editedPost}`, { body }))
  }
}
function editTemplate(site) {
  const file = path.join(siteDefs[site].dir, "src/templates/post.js")
  const original = fs.readFileSync(file, "utf8")
  if (!original.includes(" min read")) throw new Error(`${file}: " min read" not found`)
  fs.writeFileSync(file, original.replace(" min read", " minutes to read"))
  undo.push(() => fs.writeFileSync(file, original))
}
async function restore() {
  while (undo.length) await undo.pop()()
}

// ---- builds --------------------------------------------------------------------------------------
async function build(site, scenario, runIndex) {
  const { dir, env } = siteDefs[site]
  fs.mkdirSync(logDir, { recursive: true })
  const name = `${site}-${runtime}-${scenario}-${runIndex + 1}`
  const jsonFile = path.join(logDir, `${name}.json`)
  const command =
    runtime === "bun" ? ["bun", "--bun", bin, "build"] : [process.execPath, bin, "build"]
  const log = fs.createWriteStream(path.join(logDir, `${name}.log`))
  let output = ""
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [measure, "--json", jsonFile, "--", ...command], {
      cwd: dir,
      env: { ...process.env, ...env, ...(datastore ? { DATASTORE: datastore } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    })
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        output += chunk
        log.write(chunk)
      })
    child.on("error", reject)
    child.on("exit", resolve)
  })
  log.end()
  if (exitCode !== 0)
    throw new Error(
      `${name} failed (exit code ${exitCode}):\n${output.split("\n").slice(-30).join("\n")}`,
    )
  const measured = JSON.parse(fs.readFileSync(jsonFile, "utf8"))
  delete measured.timeline
  fs.writeFileSync(jsonFile, JSON.stringify(measured, null, 2))
  const phases = {}
  // parts of a step (indented below it, e.g. the pipelined worker step) as "step › part"
  let step
  // eslint-disable-next-line no-control-regex
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
    const part = step && /^ {8}(\S.*?) - ([\d.]+)s(?: - (.*))?$/.exec(line.trimEnd())
    if (part) {
      phases[`${step} › ${part[1]}`] = { seconds: Number(part[2]), detail: part[3] }
      continue
    }
    const m = /^success (.+?) - ([\d.]+)s(?: - (.*))?$/.exec(line.trim())
    step = m?.[1]
    if (m) phases[m[1]] = { seconds: Number(m[2]), detail: m[3] }
  }
  const pages = Number(/Done building (\d+) pages/.exec(output)?.[1] ?? 0)
  const result = {
    wall: measured.wallSeconds,
    pss: measured.peakPssMB,
    anon: measured.peakAnonMB,
    rss: measured.peakRssMB,
    pages,
    phases,
  }
  const queries =
    phases["run page queries"]?.detail ?? phases["run page queries and build static HTML"]?.detail
  console.log(
    `${siteDefs[site].label}, ${scenario}: ${result.wall} s, peak PSS ${result.pss} MB` +
      (queries ? `, page queries: ${queries}` : ""),
  )
  return result
}

/** deletes the contents of a directory (not the directory: it may be a mount point, e.g. a tmpfs) */
function emptyDir(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir))
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true })
}

const results = {}
process.on("SIGINT", async () => {
  await restore().catch(() => {})
  api?.kill()
  process.exit(130)
})
try {
  if (sites.some((s) => s.startsWith("api"))) await startApi()
  for (let r = 0; r < runs; r++) {
    for (const site of sites) {
      const { dir } = siteDefs[site]
      results[site] ??= Object.fromEntries(scenarios.map(([key]) => [key, []]))
      try {
        emptyDir(path.join(dir, ".cache"))
        emptyDir(path.join(dir, "public"))
        results[site].cold.push(await build(site, "cold", r))
        results[site].warm.push(await build(site, "warm", r))
        await editPost(site)
        results[site].post.push(await build(site, "post", r))
        editTemplate(site)
        results[site].template.push(await build(site, "template", r))
      } finally {
        await restore()
      }
    }
  }
} finally {
  api?.kill()
}

// ---- report --------------------------------------------------------------------------------------
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const stat = (site, scenario, key) => median(results[site][scenario].map((r) => r[key]))
const phase = (site, scenario, name) =>
  median(results[site][scenario].map((r) => r.phases[name]?.seconds ?? 0))
const fmt = (n) => n.toLocaleString("en-US")
const seconds = (n) => `${n.toFixed(1)} s`
const table = (header, rows) =>
  [
    `| ${header.join(" | ")} |`,
    `| ${header.map((_, i) => (i ? "---:" : "---")).join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n")

const pages = results[sites[0]].cold[0].pages
const PIPELINED = "run page queries and build static HTML"
const runtimeName = runtime === "bun" ? "Bun" : "Node"
const out = []
out.push(
  `${fmt(count)} posts, ${fmt(pages)} pages, little-gatsby on ${runtimeName}${datastore ? `, ${datastore} datastore` : ""}` +
    (runs > 1 ? `, median of ${runs} runs` : ""),
  "",
  table(
    [`${fmt(pages)} pages`, ...sites.map((s) => siteDefs[s].label)],
    scenarios.map(([key, label]) => [label, ...sites.map((s) => seconds(stat(s, key, "wall")))]),
  ),
  "",
  "Peak memory of the whole process tree, in MB (PSS / anon):",
  "",
  table(
    ["", ...sites.map((s) => siteDefs[s].label)],
    scenarios.map(([key, label]) => [
      label.replaceAll("**", ""),
      ...sites.map((s) => `${fmt(stat(s, key, "pss"))} / ${fmt(stat(s, key, "anon"))}`),
    ]),
  ),
  "",
  "Where the time goes (cold build):",
  "",
  table(
    ["Phase", ...sites.map((s) => siteDefs[s].label)],
    [
      ["source and transform nodes", "Source & transform nodes"],
      ["building schema", "Schema"],
      ["createPages", "createPages"],
      ["build JavaScript and HTML renderer (Vite + Rolldown)", "JS + HTML renderer bundles"],
      ["run page queries and build static HTML", "Page queries + HTML (workers)"],
      [`${PIPELINED} › start query workers`, "↳ start workers (data layer)"],
      [`${PIPELINED} › run page queries`, "↳ page queries"],
      [`${PIPELINED} › build static HTML for pages`, "↳ HTML (overlaps the queries)"],
      ["run page queries", "Page queries (main thread)"],
      ["build static HTML for pages", "HTML (main thread)"],
    ]
      .filter(([name]) => sites.some((s) => results[s].cold.some((r) => r.phases[name])))
      .map(([name, label]) => [label, ...sites.map((s) => seconds(phase(s, "cold", name)))]),
  ),
)
console.log(`\n${out.join("\n")}\n`)
if (jsonOut)
  fs.writeFileSync(
    jsonOut,
    JSON.stringify({ count, pages, runtime, datastore, runs, results }, null, 2),
  )
