#!/usr/bin/env node
// Compares gatsby-plugin-image + gatsby-plugin-sharp + gatsby-transformer-sharp (sharp) with
// @goatly/image (the libvips addon) on the same goatly site: examples/gallery and
// examples/gallery-libvips (identical but for the plugins), with generated camera-sized photos
// (generate.mjs) and their own 4. Linux only: memory is read from /proc
// (../../../examples/benchmark/measure.mjs).
//
//   node bench/bench.mjs [--photos 100] [--runs 3] [--runtime node|bun] [--avif yes|no]
//                        [--sites sharp,libvips] [--scenarios throughput,build,develop]
//                        [--json results.json]
//
//   throughput  image processing alone (throughput.mjs), in a process of its own per plugin
//   build       a cold build (no .cache and public) and then a warm one (nothing changed)
//   develop     a cold start of the develop server, then the gallery page's images as a browser
//               at 1x requests them, six at a time (an AVIF, or a WebP with --avif no, of 600 px
//               for each photo: processed on request), the same again (now written), and then
//               every other output that the page's queries asked for
//   --avif no   the gallery page without AVIF (formats: [AUTO, WEBP])
//
// The order of the plugins alternates between runs. Results are medians (and ranges) of the runs.
// Logs are written to bench/work/logs.
import { execSync, spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { generate } from "./generate.mjs"

const { values } = parseArgs({
  options: {
    photos: { type: "string", default: "100" },
    runs: { type: "string", default: "3" },
    runtime: { type: "string", default: "node" },
    avif: { type: "string", default: "yes" },
    sites: { type: "string", default: "sharp,libvips" },
    scenarios: { type: "string", default: "throughput,build,develop" },
    json: { type: "string" },
    port: { type: "string", default: "8650" },
  },
})
const runs = Number(values.runs)
const avif = values.avif !== "no"
const bun = values.runtime === "bun"
const siteNames = values.sites.split(",")
const scenarios = values.scenarios.split(",")

const here = import.meta.dirname
const repo = path.resolve(here, "../../..")
const work = path.join(here, "work")
const logDir = path.join(work, "logs")
const bin = path.join(repo, "packages/goatly/bin/goatly.js")
const measure = path.join(repo, "examples/benchmark/measure.mjs")
fs.mkdirSync(logDir, { recursive: true })

const SITES = {
  sharp: { example: "examples/gallery", label: "gatsby-plugin-image (sharp)" },
  libvips: { example: "examples/gallery-libvips", label: "@goatly/image (libvips)" },
}

const runtimeCommand = (script, ...args) =>
  bun ? ["bun", "--bun", script, ...args] : [process.execPath, script, ...args]

/**
 * A copy of the example with the generated photos (hard links) and the example's own. Its
 * node_modules links to the example's packages, but @goatly/image is a copy of its published files,
 * as a package manager installs it: goatly hashes all files of a plugin outside node_modules (a local
 * plugin, as the workspace link is) into the cache key, which costs time that sites don't spend.
 */
function prepareSite(name, photosDir) {
  const example = path.join(repo, SITES[name].example)
  const dir = path.join(work, `site-${name}`)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(path.join(dir, "content/photos"), { recursive: true })
  for (const entry of ["src", "gatsby-config.ts", "package.json", "tsconfig.json"])
    fs.cpSync(path.join(example, entry), path.join(dir, entry), { recursive: true })
  // (only in gallery-libvips: its legacy resolvers)
  fs.rmSync(path.join(dir, "src/pages/legacy.tsx"), { force: true })
  const modules = fs.realpathSync(path.join(example, "node_modules"))
  fs.mkdirSync(path.join(dir, "node_modules"))
  for (const entry of fs.readdirSync(modules)) {
    if (entry === "@goatly" || entry === ".bin") continue
    fs.symlinkSync(
      fs.realpathSync(path.join(modules, entry)),
      path.join(dir, "node_modules", entry),
      "dir",
    )
  }
  if (name === "libvips") {
    const pkg = path.join(here, "..")
    const installed = path.join(dir, "node_modules/@goatly/image")
    const { files, dependencies, optionalDependencies } = JSON.parse(
      fs.readFileSync(path.join(pkg, "package.json"), "utf8"),
    )
    fs.mkdirSync(path.join(installed, "native"), { recursive: true })
    fs.copyFileSync(path.join(pkg, "package.json"), path.join(installed, "package.json"))
    for (const entry of files.filter((f) => !f.startsWith("native") && f !== "scripts"))
      fs.cpSync(path.join(pkg, entry), path.join(installed, entry), { recursive: true })
    for (const file of fs.readdirSync(path.join(pkg, "native")).filter((f) => f.endsWith(".node")))
      fs.copyFileSync(path.join(pkg, "native", file), path.join(installed, "native", file))
    for (const dep of Object.keys(dependencies ?? {}))
      fs.symlinkSync(
        fs.realpathSync(path.join(pkg, "node_modules", dep)),
        path.join(dir, "node_modules", dep),
        "dir",
      )
    // (the libvips package for this platform, which the prebuilt addon loads from next to it, as
    // a package manager installs the optional dependency that fits)
    for (const dep of Object.keys(optionalDependencies ?? {})) {
      const from = path.join(pkg, "node_modules", dep)
      if (!fs.existsSync(from)) continue
      fs.mkdirSync(path.dirname(path.join(dir, "node_modules", dep)), { recursive: true })
      fs.symlinkSync(fs.realpathSync(from), path.join(dir, "node_modules", dep), "dir")
    }
  }
  const own = path.join(example, "content/photos")
  for (const [from, files] of [
    [photosDir, fs.readdirSync(photosDir)],
    [own, fs.readdirSync(own)],
  ])
    for (const file of files)
      fs.linkSync(path.join(from, file), path.join(dir, "content/photos", file))
  if (!avif) {
    const index = path.join(dir, "src/pages/index.tsx")
    const source = fs.readFileSync(index, "utf8")
    const changed = source.replace("formats: [AUTO, WEBP, AVIF]", "formats: [AUTO, WEBP]")
    if (changed === source) throw new Error(`${index}: no formats to change`)
    fs.writeFileSync(index, changed)
  }
  return dir
}

function clean(dir) {
  for (const sub of [".cache", "public"])
    fs.rmSync(path.join(dir, sub), { recursive: true, force: true })
}

function run(cmd, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, options)
    child.on("error", reject)
    child.on("exit", (code) => resolve(code))
  })
}

/** "1m23.456s" (bash's `times`) in seconds */
const bashSeconds = (s) => {
  const m = /^(\d+)m([\d.]+)s$/.exec(s)
  return Number(m[1]) * 60 + Number(m[2])
}

/** runs `cmd` in `cwd` under measure.mjs: wall time, peak memory, CPU time of the process tree */
async function measured(label, cwd, cmd, env = process.env) {
  const json = path.join(work, "measure.json")
  const times = path.join(work, "times.txt")
  const log = path.join(logDir, `${label}.log`)
  const out = fs.openSync(log, "w")
  const script = `"$@"; status=$?; times > "$0"; exit $status`
  const code = await run(
    process.execPath,
    [measure, "--label", label, "--json", json, "--", "bash", "-c", script, times, ...cmd],
    { cwd, env, stdio: ["ignore", out, out] },
  )
  fs.closeSync(out)
  if (code !== 0) throw new Error(`${label} failed (exit code ${code}), see ${log}`)
  const m = JSON.parse(fs.readFileSync(json, "utf8"))
  const children = fs.readFileSync(times, "utf8").trim().split("\n")[1].split(/\s+/)
  return {
    wall: m.wallSeconds,
    cpu: Number((bashSeconds(children[0]) + bashSeconds(children[1])).toFixed(2)),
    pss: m.peakPssMB,
    rss: m.peakRssMB,
  }
}

/** the images in public/static: count and bytes per format */
function publicImages(dir) {
  const result = {}
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, entry.name)
      if (entry.isDirectory()) walk(file)
      else {
        const format = path.extname(entry.name).slice(1)
        if (!["jpg", "jpeg", "png", "webp", "avif"].includes(format)) continue
        result[format] ??= { count: 0, bytes: 0 }
        result[format].count++
        result[format].bytes += fs.statSync(file).size
      }
    }
  }
  walk(path.join(dir, "public/static"))
  return result
}

async function throughput(name, photosDir, index) {
  const label = `throughput-${name}-${values.runtime}-${index}`
  const json = path.join(work, "throughput.json")
  const formats = avif ? "jpg,webp,avif" : "jpg,webp"
  const cmd = runtimeCommand(
    path.join(here, "throughput.mjs"),
    "--impl",
    name,
    "--photos",
    photosDir,
    "--formats",
    formats,
    "--json",
    json,
  )
  const m = await measured(label, here, cmd)
  const t = JSON.parse(fs.readFileSync(json, "utf8"))
  return {
    ...m,
    wall: t.wallSeconds,
    outputs: t.outputs,
    perSecond: t.outputsPerSecond,
    byFormat: t.byFormat,
    versions: t.versions,
  }
}

async function build(name, dir, index) {
  clean(dir)
  const cold = await measured(
    `build-cold-${name}-${values.runtime}-${index}`,
    dir,
    runtimeCommand(bin, "build"),
  )
  const images = publicImages(dir)
  const warm = await measured(
    `build-warm-${name}-${values.runtime}-${index}`,
    dir,
    runtimeCommand(bin, "build"),
  )
  return { cold, warm, images }
}

// --- develop ---

function descendants(root) {
  const children = new Map()
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8")
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
      if (!children.has(ppid)) children.set(ppid, [])
      children.get(ppid).push(Number(entry))
    } catch {}
  }
  const out = [root]
  for (let i = 0; i < out.length; i++) for (const c of children.get(out[i]) ?? []) out.push(c)
  return out
}

/** the PSS of a process tree, in MB */
function pss(root) {
  let kb = 0
  for (const pid of descendants(root)) {
    try {
      kb += Number(
        /^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))?.[1] ?? 0,
      )
    } catch {}
  }
  return Math.round(kb / 1024)
}

/** fetches `urls`, `concurrency` at a time: the total time and each request's */
async function fetchAll(urls, concurrency = 6) {
  const latencies = []
  let next = 0
  const start = performance.now()
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < urls.length) {
        const url = urls[next++]
        const t = performance.now()
        const res = await fetch(url)
        const body = await res.arrayBuffer()
        const type = res.headers.get("content-type") ?? ""
        if (!res.ok || !body.byteLength || !type.startsWith("image/"))
          throw new Error(`${url}: ${res.status} ${type} (${body.byteLength} bytes)`)
        latencies.push(performance.now() - t)
      }
    }),
  )
  latencies.sort((a, b) => a - b)
  const at = (q) =>
    Number(latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))].toFixed(1))
  return {
    requests: urls.length,
    totalSeconds: Number(((performance.now() - start) / 1000).toFixed(2)),
    p50ms: at(0.5),
    p95ms: at(0.95),
  }
}

/** every gatsbyImageData in a page-data result */
function imageData(value, found = []) {
  if (value && typeof value === "object") {
    if (value.images && value.layout) found.push(value)
    else for (const v of Object.values(value)) imageData(v, found)
  }
  return found
}

const srcSetUrls = (srcSet) => srcSet.split(",").map((entry) => entry.trim().split(/\s+/))

async function develop(name, dir, index, port) {
  clean(dir)
  const env = { ...process.env }
  delete env.CI // (lazy images are off on CI)
  const log = fs.openSync(path.join(logDir, `develop-${name}-${values.runtime}-${index}.log`), "w")
  const start = performance.now()
  const [cmd, ...args] = runtimeCommand(bin, "develop", "-p", String(port))
  const child = spawn(cmd, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] })
  try {
    await new Promise((resolve, reject) => {
      let output = ""
      const timer = setTimeout(() => reject(new Error(`develop didn't start:\n${output}`)), 300_000)
      const onData = (data) => {
        fs.writeSync(log, data)
        output += data
        if (output.includes("/___graphql")) {
          clearTimeout(timer)
          resolve()
        }
      }
      child.stdout.on("data", onData)
      child.stderr.on("data", onData)
      child.on("exit", (code) => reject(new Error(`develop exited (${code}):\n${output}`)))
    })
    const ready = (performance.now() - start) / 1000
    let peak = pss(child.pid)
    const sampler = setInterval(() => (peak = Math.max(peak, pss(child.pid))), 100)
    const base = `http://localhost:${port}`
    const t = performance.now()
    const res = await fetch(`${base}/page-data/index/page-data.json`)
    if (!res.ok) throw new Error(`page-data: ${res.status}`)
    const pageData = await res.json()
    const pageDataSeconds = (performance.now() - t) / 1000
    const images = imageData(pageData.result).filter(
      (i) => i.layout === "constrained" && i.width > 100,
    )
    if (images.length < 2) throw new Error(`the gallery page has ${images.length} images`)
    const type = avif ? "image/avif" : "image/webp"
    const shown = images.map((i) => {
      const source = i.images.sources.find((s) => s.type === type)
      const entry = srcSetUrls(source.srcSet).find(([, w]) => w === "600w")
      return base + entry[0]
    })
    const first = await fetchAll(shown)
    const again = await fetchAll(shown)
    const rest = new Set()
    for (const i of images) {
      for (const s of [i.images.fallback, ...i.images.sources])
        for (const [url] of srcSetUrls(s.srcSet)) rest.add(base + url)
    }
    for (const url of shown) rest.delete(url)
    const all = await fetchAll([...rest])
    clearInterval(sampler)
    return {
      readySeconds: Number(ready.toFixed(2)),
      pageDataSeconds: Number(pageDataSeconds.toFixed(2)),
      first,
      again,
      rest: all,
      peakPssMB: peak,
    }
  } finally {
    child.kill("SIGTERM")
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000)
      child.on("exit", () => {
        clearTimeout(timer)
        resolve()
      })
    })
    fs.closeSync(log)
  }
}

// --- report ---

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
function cell(xs, unit = "", digits = 1) {
  const f = (x) => x.toFixed(digits)
  if (xs.length === 1) return `${f(xs[0])}${unit}`
  return `${f(median(xs))}${unit} (${f(Math.min(...xs))}–${f(Math.max(...xs))})`
}

function table(title, rows) {
  console.log(`\n${title}\n`)
  console.log(`| | ${siteNames.map((n) => SITES[n].label).join(" | ")} |`)
  console.log(`| --- | ${siteNames.map(() => "---:").join(" | ")} |`)
  for (const [label, get, unit, digits] of rows) {
    const cells = siteNames.map((n) => {
      const xs = results[n].map(get).filter((x) => typeof x === "number")
      return xs.length ? cell(xs, unit, digits) : ""
    })
    console.log(`| ${label} | ${cells.join(" | ")} |`)
  }
}

// --- main ---

const vipshome = process.env.VIPSHOME
const photosDir = await generate(Number(values.photos))
// (sharp's libvips, loaded here to generate the photos, set VIPSHOME: not for the sites' processes)
if (vipshome === undefined) delete process.env.VIPSHOME
else process.env.VIPSHOME = vipshome
const sites = Object.fromEntries(siteNames.map((n) => [n, prepareSite(n, photosDir)]))
const results = Object.fromEntries(siteNames.map((n) => [n, []]))
for (let i = 0; i < runs; i++) {
  const order = i % 2 ? [...siteNames].reverse() : siteNames
  for (const name of order) {
    const result = {}
    if (scenarios.includes("throughput")) result.throughput = await throughput(name, photosDir, i)
    if (scenarios.includes("build")) result.build = await build(name, sites[name], i)
    if (scenarios.includes("develop"))
      result.develop = await develop(name, sites[name], i, Number(values.port) + i)
    results[name].push(result)
    console.error(`[bench] run ${i + 1}/${runs} ${name}: ${JSON.stringify(result)}`)
  }
}

const runtime = bun
  ? `Bun ${execSync("bun --version").toString().trim()}`
  : `Node ${process.versions.node}`
console.log(
  `\n${values.photos} generated photos (and the example's 4 in the sites), ${runs} run(s), ${runtime}, AVIF ${avif ? "on" : "off"}`,
)
for (const name of siteNames) {
  const versions = results[name][0]?.throughput?.versions
  if (versions) console.log(`${SITES[name].label}: ${JSON.stringify(versions)}`)
}
if (scenarios.includes("throughput"))
  table("Image processing alone (throughput.mjs)", [
    ["outputs", (r) => r.throughput.outputs, "", 0],
    ["wall time", (r) => r.throughput.wall, " s"],
    ["outputs/s", (r) => r.throughput.perSecond, ""],
    ["CPU time", (r) => r.throughput.cpu, " s"],
    ["peak RSS", (r) => r.throughput.rss, " MB", 0],
  ])
if (scenarios.includes("build"))
  table("goatly build", [
    ["cold build", (r) => r.build.cold.wall, " s"],
    ["cold build CPU time", (r) => r.build.cold.cpu, " s"],
    ["cold build peak PSS", (r) => r.build.cold.pss, " MB", 0],
    ["warm build", (r) => r.build.warm.wall, " s"],
    ["warm build peak PSS", (r) => r.build.warm.pss, " MB", 0],
    [
      "images written",
      (r) => Object.values(r.build.images).reduce((s, f) => s + f.count, 0),
      "",
      0,
    ],
    [
      "image bytes",
      (r) => Object.values(r.build.images).reduce((s, f) => s + f.bytes, 0) / 1e6,
      " MB",
    ],
  ])
if (scenarios.includes("develop"))
  table("goatly develop (lazy images)", [
    ["start (cold .cache)", (r) => r.develop.readySeconds, " s"],
    ["gallery page-data", (r) => r.develop.pageDataSeconds, " s", 2],
    ["first request of the shown images: all", (r) => r.develop.first.totalSeconds, " s", 2],
    ["… per image, median", (r) => r.develop.first.p50ms, " ms", 0],
    ["… per image, p95", (r) => r.develop.first.p95ms, " ms", 0],
    ["again (written): per image, median", (r) => r.develop.again.p50ms, " ms", 1],
    ["every other output: all", (r) => r.develop.rest.totalSeconds, " s"],
    ["peak PSS while serving images", (r) => r.develop.peakPssMB, " MB", 0],
  ])
if (values.json) fs.writeFileSync(values.json, JSON.stringify({ args: values, results }, null, 2))
