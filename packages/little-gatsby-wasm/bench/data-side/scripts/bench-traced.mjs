#!/usr/bin/env node
// Runs the benchmark scenarios on this API site (and, for comparisons, on the Markdown site in
// ../benchmark), and prints the results as Markdown tables (Linux only, like measure.mjs):
//
//   node bench.mjs [--posts 20000] [--profile small|large] [--sections n]
//                  [--sites api,api-delta] [--runtime node|bun] [--runs 1] [--datastore sqlite]
//                  [--latency ms] [--json results.json]
//
//   --posts      generate this many posts for the sites first (default: use the existing ones)
//   --profile    with --posts: the content of the posts (see generate.mjs)
//                small: the posts of the Markdown site, about 2 KB of HTML per post page
//                large: bigger pages, like CMS entries with references: 20 extra sections (about
//                33 KB of HTML), an author, categories, related posts, images and SEO fields,
//                plus author and category pages
//   --sections   with --posts: the number of extra sections per post (default: by profile)
//   --sites      api: this site, every entry fetched on every build (API_SYNC=full)
//                api-delta: this site, only changed entries fetched on warm builds (API_SYNC=delta)
//                markdown: ../benchmark, gatsby-source-filesystem + gatsby-transformer-remark
//                (FAST_HASH=1), with the same post bodies (the large profile's references and
//                images are API-only)
//                default: api,api-delta
//   --runs       repeat every scenario and report the median (and the range)
//   --latency    milliseconds the API server waits before each response (default 0: localhost)
//
// Per site: a cold build (empty .cache and public), a warm build with nothing changed, a warm build
// after editing one post, with the large profile a warm build after editing one author (about
// 1/200 of the posts reference them), and a warm build after editing the post template. The edits
// are undone at the end. The API server runs in its own process, outside the measured process tree.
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
const profileOption = opt("--profile")
const sectionsOption = opt("--sections")
const sites = opt("--sites", "api,api-delta").split(",")
const runtime = opt("--runtime", "node")
const runs = Number(opt("--runs", 1))
const datastore = opt("--datastore")
const latency = Number(opt("--latency", 0))
const jsonOut = opt("--json")
if ((profileOption || sectionsOption) && !posts)
  throw new Error("--profile and --sections need --posts: they select the posts to generate")

const here = "/home/user/little-gatsby/examples/benchmark-api"
const traceDir = process.env.BENCH_TRACE_DIR
const markdownDir = path.join(here, "../benchmark")
const bin = path.join(here, "../../packages/little-gatsby/bin/little-gatsby.js")
const measure = path.join(markdownDir, "measure.mjs")
const logDir = path.join(here, "bench-logs")
const dataDir = path.join(here, "data")
const apiPort = Number(process.env.PORT ?? 4100)
const apiUrl = `http://127.0.0.1:${apiPort}`

const siteDefs = {
  api: { label: "API (full sync)", dir: here, env: { API_SYNC: "full", API_URL: apiUrl } },
  "api-delta": {
    label: "API (delta sync)",
    dir: here,
    env: { API_SYNC: "delta", API_URL: apiUrl },
  },
  markdown: { label: "Markdown", dir: markdownDir, env: { FAST_HASH: "1" } },
}
for (const site of sites) if (!siteDefs[site]) throw new Error(`unknown site "${site}"`)
const usesApi = sites.some((s) => s.startsWith("api"))
const usesMarkdown = sites.includes("markdown")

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
  const profileArgs = [
    ...(profileOption ? ["--profile", profileOption] : []),
    ...(sectionsOption ? ["--sections", sectionsOption] : []),
  ]
  // (always: the Markdown posts get the sections of the API's profile)
  await run("node", ["generate.mjs", posts, ...profileArgs], { cwd: here })
  if (usesMarkdown) {
    const { sections } = JSON.parse(fs.readFileSync(path.join(dataDir, "meta.json"), "utf8"))
    await run("node", ["generate.mjs", posts, "--sections", String(sections)], {
      cwd: markdownDir,
    })
  }
}
const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}
// (data written before the profiles have no meta: they are the small profile)
const apiMeta = readJson(path.join(dataDir, "meta.json"), { profile: "small", sections: 0 })
const markdownMeta = readJson(path.join(markdownDir, "content.meta.json"), { sections: 0 })
if (usesApi && usesMarkdown && apiMeta.sections !== markdownMeta.sections)
  throw new Error(
    `The posts of the sites have different sections (API ${apiMeta.sections}, Markdown ${markdownMeta.sections}): use --posts <n>`,
  )
const meta = usesApi ? apiMeta : { profile: "small", sections: markdownMeta.sections }
// (the author scenario needs the large profile's authors, on an API site)
const large = usesApi && meta.profile === "large"
const markdownCount = () =>
  fs.readdirSync(path.join(markdownDir, "content")).filter((f) => f.endsWith(".md")).length
const apiCount = () => {
  const data = fs.readFileSync(path.join(dataDir, "posts.jsonl"))
  let lines = 0
  for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, i + 1)) lines++
  return lines
}
const counts = new Set([
  ...(usesMarkdown ? [markdownCount()] : []),
  ...(usesApi ? [apiCount()] : []),
])
if (counts.size !== 1)
  throw new Error(`The sites have different numbers of posts (${[...counts]}): use --posts <n>`)
const count = [...counts][0]
const editedPost = Math.floor(count / 2)
const editedAuthor = 5
const apiBytes = usesApi
  ? fs
      .readdirSync(dataDir)
      .filter((f) => f.endsWith(".jsonl"))
      .reduce((sum, f) => sum + fs.statSync(path.join(dataDir, f)).size, 0)
  : 0

const scenarios = [
  ["cold", "**Cold build** (no `.cache`, `public`)"],
  ["warm", "**Warm build**, nothing changed"],
  ["post", "**Warm build**, one post edited"],
  ...(large ? [["author", "**Warm build**, one author edited"]] : []),
  ["template", "**Warm build**, post template edited (code change)"],
]
/** whether a site has a scenario: the Markdown site has no authors */
const hasScenario = (site, scenario) => scenario !== "author" || site !== "markdown"

// ---- API server ----------------------------------------------------------------------------------
let api
async function startApi() {
  api = spawn(process.execPath, [path.join(here, "api-server.mjs")], {
    env: { ...process.env, PORT: String(apiPort), API_LATENCY_MS: String(latency) },
    stdio: ["ignore", "pipe", "inherit"],
    // (its own process group: Ctrl-C must not stop it before restore() undid the edits through it)
    detached: true,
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
async function editAuthor() {
  const { name } = await apiRequest("GET", `/authors/${editedAuthor}`)
  await apiRequest("PATCH", `/authors/${editedAuthor}`, { name: `${name} (edited)` })
  undo.push(() => apiRequest("PATCH", `/authors/${editedAuthor}`, { name }))
}
function editTemplate(site) {
  const file = path.join(siteDefs[site].dir, "src/templates/post.js")
  const original = fs.readFileSync(file, "utf8")
  if (!original.includes(" min read")) throw new Error(`${file}: " min read" not found`)
  fs.writeFileSync(file, original.replace(" min read", " minutes to read"))
  undo.push(() => fs.writeFileSync(file, original))
}
let restoring
/**
 * undoes every edit, also when one of the undos fails (and then throws the first error). Calls
 * while it runs (Ctrl-C stops the build, so its `finally` and the SIGINT handler both call it)
 * share one run.
 */
function restore() {
  restoring ??= (async () => {
    let failure
    while (undo.length) {
      try {
        await undo.pop()()
      } catch (error) {
        console.error(`could not undo an edit: ${error.message}`)
        failure ??= error
      }
    }
    if (failure) throw failure
  })().finally(() => (restoring = undefined))
  return restoring
}

// ---- output size ---------------------------------------------------------------------------------
/** the number and total size of the HTML pages and page-data files in public */
function outputSize(dir) {
  const size = { pages: 0, html: 0, pageData: 0, postHtml: 0, postPageData: 0, posts: 0 }
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name)
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(file, rel)
      else if (entry.name === "index.html") {
        const bytes = fs.statSync(file).size
        size.pages++
        size.html += bytes
        if (rel.startsWith("posts/")) {
          size.posts++
          size.postHtml += bytes
        }
      } else if (entry.name === "page-data.json") {
        const bytes = fs.statSync(file).size
        size.pageData += bytes
        if (rel.startsWith("page-data/posts/")) size.postPageData += bytes
      }
    }
  }
  walk(path.join(dir, "public"), "")
  return size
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
  const t0 = performance.now()
  const stamped = []
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [measure, "--json", jsonFile, "--", ...command], {
      cwd: dir,
      env: {
        ...process.env,
        ...env,
        ...(datastore ? { DATASTORE: datastore } : {}),
        ...(traceDir
          ? { LITTLE_GATSBY_GOVERNOR_TRACE: path.join(traceDir, `${name}.governor.csv`) }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        output += chunk
        log.write(chunk)
        stamped.push([Math.round(performance.now() - t0), String(chunk)])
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
  if (traceDir) {
    fs.writeFileSync(
      path.join(traceDir, `${name}.timeline.json`),
      JSON.stringify(measured.timeline),
    )
    fs.writeFileSync(path.join(traceDir, `${name}.stamped.json`), JSON.stringify(stamped))
  }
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
  const queryDetail =
    phases["run page queries"]?.detail ?? phases["run page queries and build static HTML"]?.detail
  // the page queries that ran: "1257/1257 …" on the main thread, "21252/21252 … - 3 workers, 21252
  // queries" in workers, where the first numbers count the pages (0 when no step ran: no queries)
  const queries =
    Number(/^(\d+)\//.exec(phases["run page queries"]?.detail ?? "")?.[1] ?? 0) +
    Number(
      /(\d+) queries/.exec(phases["run page queries and build static HTML"]?.detail ?? "")?.[1] ??
        0,
    )
  const result = {
    wall: measured.wallSeconds,
    pss: measured.peakPssMB,
    anon: measured.peakAnonMB,
    rss: measured.peakRssMB,
    pages,
    queries,
    phases,
  }
  if (scenario === "cold") result.output = outputSize(dir)
  console.log(
    `${siteDefs[site].label}, ${scenario}: ${result.wall} s, peak PSS ${result.pss} MB` +
      (queryDetail ? `, page queries: ${queryDetail}` : ""),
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
// (the API server is detached: stop it however this process ends)
process.on("exit", () => api?.kill())
try {
  if (usesApi) await startApi()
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
        if (large && hasScenario(site, "author")) {
          await editAuthor()
          results[site].author.push(await build(site, "author", r))
        }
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
const values = (site, scenario, get) => results[site][scenario].map(get)
const stat = (site, scenario, key) => median(values(site, scenario, (r) => r[key]))
const phase = (site, scenario, name) =>
  median(values(site, scenario, (r) => r.phases[name]?.seconds ?? 0))
const fmt = (n) => n.toLocaleString("en-US")
const seconds = (n) => `${n.toFixed(1)} s`
const kb = (bytes) => `${fmt(Math.round(bytes / 1024))} KB`
const mb = (bytes) => `${fmt(Math.round(bytes / 1e6))} MB`
/** the median wall time, with the range of the runs */
const wall = (site, scenario) => {
  if (!hasScenario(site, scenario)) return "–"
  const all = values(site, scenario, (r) => r.wall)
  const text = seconds(median(all))
  return all.length > 1
    ? `${text} (${Math.min(...all).toFixed(1)}–${Math.max(...all).toFixed(1)})`
    : text
}
const cell = (site, scenario, format) => (hasScenario(site, scenario) ? format() : "–")
const table = (header, rows) =>
  [
    `| ${header.join(" | ")} |`,
    `| ${header.map((_, i) => (i ? "---:" : "---")).join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n")

// (the sites have different pages with the large profile: author and category pages are API-only)
const pagesOf = (site) => results[site].cold[0].pages
const pageCounts = [...new Set(sites.map(pagesOf))]
const pages = pageCounts.length === 1 ? pageCounts[0] : undefined
const PIPELINED = "run page queries and build static HTML"
const SOURCE = "source and transform nodes"
const runtimeName = runtime === "bun" ? "Bun" : "Node"
const labels = sites.map((s) =>
  pages === undefined ? `${siteDefs[s].label}, ${fmt(pagesOf(s))} pages` : siteDefs[s].label,
)
const plainLabel = (label) => label.replaceAll("**", "")
const out = []
out.push(
  `${fmt(count)} posts (${meta.profile} profile` +
    (meta.sections ? `, ${meta.sections} extra sections` : "") +
    `), ${pages === undefined ? "" : `${fmt(pages)} pages, `}little-gatsby on ${runtimeName}` +
    (datastore ? `, ${datastore} datastore` : "") +
    (usesApi ? `, API ${mb(apiBytes)} of JSON` : "") +
    (latency ? `, ${latency} ms API latency` : "") +
    (runs > 1 ? `, median (and range) of ${runs} runs` : ""),
  "",
  table(
    [pages === undefined ? "" : `${fmt(pages)} pages`, ...labels],
    scenarios.map(([key, label]) => [label, ...sites.map((s) => wall(s, key))]),
  ),
  "",
  "Peak memory of the whole process tree, in MB (PSS / anon):",
  "",
  table(
    ["", ...labels],
    scenarios.map(([key, label]) => [
      plainLabel(label),
      ...sites.map((s) =>
        cell(
          s,
          key,
          () =>
            `${fmt(Math.round(stat(s, key, "pss")))} / ${fmt(Math.round(stat(s, key, "anon")))}`,
        ),
      ),
    ]),
  ),
  "",
  "Sourcing (source and transform nodes) and page queries that ran:",
  "",
  table(
    ["", ...labels],
    scenarios.map(([key, label]) => [
      plainLabel(label),
      ...sites.map((s) =>
        cell(s, key, () => `${seconds(phase(s, key, SOURCE))}, ${fmt(stat(s, key, "queries"))}`),
      ),
    ]),
  ),
  "",
  "Output of the cold build (`public`):",
  "",
  table(
    ["", ...labels],
    [
      ["HTML, all pages", (o) => mb(o.html)],
      ["page-data, all pages", (o) => mb(o.pageData)],
      ["HTML per post page", (o) => kb(o.postHtml / Math.max(1, o.posts))],
      ["page-data per post page", (o) => kb(o.postPageData / Math.max(1, o.posts))],
    ].map(([label, format]) => [label, ...sites.map((s) => format(results[s].cold[0].output))]),
  ),
  "",
  "Where the time goes (cold build):",
  "",
  table(
    ["Phase", ...labels],
    [
      [SOURCE, "Source & transform nodes"],
      ["building schema", "Schema"],
      ["createPages", "createPages"],
      ["build JavaScript and HTML renderer (Vite + Rolldown)", "JS + HTML renderer bundles"],
      [PIPELINED, "Page queries + HTML (workers)"],
      [`${PIPELINED} › persist data for the query workers`, "↳ persist data for the workers"],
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
    JSON.stringify(
      {
        ...meta,
        count,
        pages: Object.fromEntries(sites.map((s) => [s, pagesOf(s)])),
        runtime,
        datastore,
        latency,
        runs,
        apiBytes,
        results,
      },
      null,
      2,
    ),
  )
