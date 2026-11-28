// Shared helpers of the spike microbenchmarks. Run benches with
//   node --expose-gc bench/<name>.mjs [--n 100000,200000,400000] [--runs 3]
// Each bench writes bench/results/<name>.json: { name, machine, results: [{ n, metric, ts, wasm, unit, ... }] }
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"

export const args = process.argv.slice(2)
export const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1]
}
/** the scales: pages of the API small profile; posts ≈ pages / 1.05 (posts + list pages + tags) */
export const SCALES = opt("--n", "100000,200000,400000").split(",").map(Number)
export const RUNS = Number(opt("--runs", 3))
export const postsFor = (pages) => Math.round((pages - 21) / 1.05)

export function gc() {
  if (!global.gc) throw new Error("run with node --expose-gc")
  global.gc()
  global.gc()
}

export function heapUsed() {
  gc()
  return process.memoryUsage().heapUsed
}

/** RSS and PSS of this process in bytes (Linux) */
export function procMemory() {
  const text = fs.readFileSync("/proc/self/smaps_rollup", "utf8")
  const get = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024
  return { rss: get("Rss"), pss: get("Pss"), anon: get("Anonymous") }
}

/** runs fn `runs` times, returns { median, min, max } in ms */
export async function time(fn, runs = RUNS) {
  const ms = []
  for (let i = 0; i < runs; i++) {
    const t = performance.now()
    await fn(i)
    ms.push(performance.now() - t)
  }
  ms.sort((a, b) => a - b)
  return { median: ms[Math.floor(ms.length / 2)], min: ms[0], max: ms[ms.length - 1], runs: ms }
}

export class Results {
  constructor(name) {
    this.name = name
    this.rows = []
    this.file = path.join(import.meta.dirname, "results", `${name}.json`)
  }
  /** one comparison: ts and wasm are {median,min,max} (ms) or plain numbers (bytes, ns, ...) */
  add(row) {
    this.rows.push(row)
    const f = (v) =>
      v == null
        ? "-"
        : typeof v === "number"
          ? v.toFixed(2)
          : `${v.median.toFixed(2)} [${v.min.toFixed(2)}–${v.max.toFixed(2)}]`
    const ratio =
      row.ts != null && row.wasm != null
        ? (
            (typeof row.ts === "number" ? row.ts : row.ts.median) /
            (typeof row.wasm === "number" ? row.wasm : row.wasm.median)
          ).toFixed(2) + "×"
        : ""
    console.log(
      `${this.name} n=${row.n} ${row.metric}: ts ${f(row.ts)} | wasm ${f(row.wasm)} ${row.unit ?? "ms"} ${ratio}`,
    )
    this.save()
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(
      this.file,
      JSON.stringify(
        {
          name: this.name,
          machine: {
            cpus: os.cpus().length,
            model: os.cpus()[0]?.model,
            memGB: Math.round(os.totalmem() / 2 ** 30),
            node: process.version,
          },
          results: this.rows,
        },
        null,
        1,
      ),
    )
  }
}

/** path of a module of the built little-gatsby package (packages/little-gatsby/dist/...) */
export const lg = (rel) => new URL(`../../little-gatsby/dist/${rel}`, import.meta.url).href

/**
 * API-benchmark-shaped Post entries, as the API serves them (examples/benchmark-api/generate.mjs,
 * small profile), without the I/O: { id, slug, title, date, updatedAt, description, tags, excerpt,
 * readingTime, body }. Turn them into nodes like examples/benchmark-api/gatsby-node.mjs does
 * (postId: id, id: createNodeId(`Post-${id}`), internal: { type: "Post", contentDigest }).
 */
export async function* apiPosts(count, updatedAt = "2026-11-27T00:00:00.000Z") {
  const { generatePosts } = await import("../../../examples/benchmark/posts.mjs")
  for (const post of generatePosts(count))
    yield {
      id: post.index,
      slug: post.name,
      title: post.title,
      date: post.date,
      updatedAt,
      description: post.description,
      tags: post.tags,
      excerpt: post.excerpt,
      readingTime: post.timeToRead,
      body: post.html,
    }
}
