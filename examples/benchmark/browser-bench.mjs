#!/usr/bin/env node
// Browser cost of a served site (Chromium via Playwright, CPU throttled):
// - first load of each page with an empty cache: time until `onInitialClientRender` (the page is
//   hydrated), main-thread script time, and the JavaScript the page downloaded
// - client-side navigation from the first page to its first post link: click → `onRouteUpdate`
//
// The site marks both moments with performance.mark (see gatsby-browser.js of this site).
//
//   node browser-bench.mjs [--json out.json] [--runs 15] [--cpu 4] <baseUrl> [pagePath ...]
//
//   node browser-bench.mjs http://127.0.0.1:9000 / /posts/post-1/ /tags/tag-1/
import fs from "node:fs"
import { createRequire } from "node:module"

const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = argv.indexOf(name)
  return i === -1 ? fallback : argv.splice(i, 2)[1]
}
const jsonOut = opt("--json", undefined)
const runs = Number(opt("--runs", 15))
const cpu = Number(opt("--cpu", 4))
const [baseUrl, ...pageArgs] = argv
const pages = pageArgs.length ? pageArgs : ["/"]
if (!baseUrl) {
  console.error(
    "usage: node browser-bench.mjs [--json out.json] [--runs N] [--cpu N] <baseUrl> [pagePath ...]",
  )
  process.exit(2)
}

const { chromium } = createRequire(import.meta.url)("playwright")
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : NaN
}
const round = (n, d = 1) => Number(n.toFixed(d))

const browser = await chromium.launch()

async function freshPage() {
  const context = await browser.newContext()
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu })
  await cdp.send("Performance.enable")
  const errors = []
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()))
  return { context, page, cdp, errors }
}

const waitForMark = (page, name) =>
  page.waitForFunction((n) => performance.getEntriesByName(n).length > 0, name, { timeout: 60_000 })

async function firstLoad(path) {
  const { context, page, cdp, errors } = await freshPage()
  await page.goto(baseUrl + path, { waitUntil: "load" })
  await waitForMark(page, "goatly:initial-render")
  const metrics = Object.fromEntries(
    (await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]),
  )
  const timing = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0]
    const js = performance
      .getEntriesByType("resource")
      .filter((r) => r.name.endsWith(".js"))
      .reduce((sum, r) => sum + r.decodedBodySize, 0)
    return {
      initialRender: performance.getEntriesByName("goatly:initial-render")[0].startTime,
      domContentLoaded: nav.domContentLoadedEventEnd,
      load: nav.loadEventEnd,
      jsBytes: js,
    }
  })
  await context.close()
  if (errors.length) throw new Error(`errors on ${path}: ${errors.join("; ")}`)
  return { ...timing, scriptMs: metrics.ScriptDuration * 1000, taskMs: metrics.TaskDuration * 1000 }
}

async function navigation(path) {
  const { context, page, errors } = await freshPage()
  await page.goto(baseUrl + path, { waitUntil: "networkidle" })
  await waitForMark(page, "goatly:initial-render")
  const link = page.locator('a[href^="/posts/"]').first()
  await link.hover() // like a user: Gatsby prefetches the page on hover
  await page.waitForLoadState("networkidle")
  // (the first page's onRouteUpdate has set one already)
  const before = await page.evaluate(
    () => performance.getEntriesByName("goatly:route-update").length,
  )
  await page.evaluate(() => performance.mark("goatly:click"))
  await link.click()
  await page.waitForFunction(
    (n) => performance.getEntriesByName("goatly:route-update").length > n,
    before,
    { timeout: 60_000 },
  )
  const ms = await page.evaluate(
    () =>
      performance.getEntriesByName("goatly:route-update").at(-1).startTime -
      performance.getEntriesByName("goatly:click")[0].startTime,
  )
  await context.close()
  if (errors.length) throw new Error(`errors navigating from ${path}: ${errors.join("; ")}`)
  return ms
}

const result = { baseUrl, cpuThrottling: cpu, runs, pages: {}, navigation: {} }
for (const path of pages) {
  await firstLoad(path) // warm the server and the OS caches, not measured
  const samples = []
  for (let i = 0; i < runs; i++) samples.push(await firstLoad(path))
  const pick = (k) => round(median(samples.map((s) => s[k])))
  result.pages[path] = {
    initialRenderMs: pick("initialRender"),
    scriptMs: pick("scriptMs"),
    taskMs: pick("taskMs"),
    domContentLoadedMs: pick("domContentLoaded"),
    loadMs: pick("load"),
    jsKB: round(median(samples.map((s) => s.jsBytes)) / 1024),
  }
  const p = result.pages[path]
  console.log(
    `${path}: hydrated after ${p.initialRenderMs} ms, script ${p.scriptMs} ms, tasks ${p.taskMs} ms, ${p.jsKB} kB JS (median of ${runs}, CPU ×${cpu})`,
  )
}
const from = pages[0]
await navigation(from)
const navSamples = []
for (let i = 0; i < runs; i++) navSamples.push(await navigation(from))
result.navigation = { from, toFirstPostMs: round(median(navSamples)) }
console.log(
  `navigation ${from} → first post: ${result.navigation.toFirstPostMs} ms (median of ${runs})`,
)

await browser.close()
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(result, null, 2))
