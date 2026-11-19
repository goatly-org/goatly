#!/usr/bin/env node
// Server rendering throughput of a built site: loads its SSR bundle (.cache/page-ssr/render-page.mjs)
// and renders pages from their page-data, in one thread, without writing files. This isolates the
// renderer (React or Redact) from queries, file I/O and workers.
//
//   node ssr-bench.mjs [--json out.json] [--rounds 5] [--pages 300] <siteDir>
//
// Renders up to --pages pages (posts, list and tag pages, in a fixed order) once to warm up, then
// --rounds more times, and reports the median round.
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = argv.indexOf(name)
  return i === -1 ? fallback : argv.splice(i, 2)[1]
}
const jsonOut = opt("--json", undefined)
const rounds = Number(opt("--rounds", 5))
const maxPages = Number(opt("--pages", 300))
const siteDir = path.resolve(argv[0] ?? ".")

const pageDataDir = path.join(siteDir, "public/page-data")
const all = []
;(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(dir, e.name))
    else if (e.name === "page-data.json" && !dir.includes(`${path.sep}sq${path.sep}`))
      all.push(path.join(dir, e.name))
  }
})(pageDataDir)
all.sort()
const kinds = (re) => all.filter((f) => re.test(f))
// a mix like the site: mostly posts, some list and tag pages
const posts = kinds(/\/posts\//)
const lists = kinds(/page-data\/(index|page\/\d+)\//)
const tags = kinds(/\/tags\//)
const pick = (list, n) => list.slice(0, Math.max(0, Math.min(n, list.length)))
const nLists = Math.min(lists.length, Math.round(maxPages * 0.05))
const nTags = Math.min(tags.length, Math.round(maxPages * 0.05))
const selected = [
  ...pick(posts, maxPages - nLists - nTags),
  ...pick(lists, nLists),
  ...pick(tags, nTags),
]
const inputs = selected.map((file) => {
  const pageData = JSON.parse(fs.readFileSync(file, "utf8"))
  return {
    pagePath: pageData.path,
    pageData,
    scripts: ["/assets/app.js"],
    modulePreloads: [],
    stylesheets: [],
    pageDataUrl: `/page-data${pageData.path === "/" ? "/index" : pageData.path.replace(/\/$/, "")}/page-data.json`,
    buildHash: "bench",
  }
})

// like builds: React's server renderer loads its production build only with NODE_ENV=production
process.env.NODE_ENV ??= "production"
const { renderPage } = await import(
  pathToFileURL(path.join(siteDir, ".cache/page-ssr/render-page.mjs")).href
)

async function round() {
  let bytes = 0
  const start = performance.now()
  for (const input of inputs) bytes += (await renderPage(input)).html.length
  return { ms: performance.now() - start, bytes }
}

await round() // warm-up (JIT, lazy page component chunks)
const times = []
let bytes = 0
for (let i = 0; i < rounds; i++) {
  const r = await round()
  times.push(r.ms)
  bytes = r.bytes
}
times.sort((a, b) => a - b)
const median = times[Math.floor(times.length / 2)]
const result = {
  siteDir,
  pages: inputs.length,
  mix: {
    posts: selected.filter((f) => f.includes("/posts/")).length,
    lists: nLists,
    tags: nTags,
  },
  rounds,
  medianRoundMs: Number(median.toFixed(1)),
  msPerPage: Number((median / inputs.length).toFixed(3)),
  pagesPerSecond: Math.round(inputs.length / (median / 1000)),
  htmlBytesPerRound: bytes,
  roundsMs: times.map((t) => Number(t.toFixed(1))),
}
console.log(
  `${result.pages} pages: ${result.msPerPage} ms/page, ${result.pagesPerSecond} pages/s (median of ${rounds} rounds, ${(bytes / 1024 / 1024).toFixed(1)} MB HTML per round)`,
)
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(result, null, 2))
