#!/usr/bin/env node
// Image throughput without a site: the jobs that the gallery's queries create for each photo, run
// by a plugin's own job function (gatsby-plugin-sharp's or @goatly/image's IMAGE_PROCESSING), as
// many at once as goatly runs jobs (one per CPU). Per photo, as gatsbyImageData asks for them:
//
//   index page   constrained, 600 px wide: 150, 300, 600 and 1200 px, in each of the formats
//   photo page   full width, breakpoints [480, 960]: 480 and 960 px, JPEG and WebP
//
//   node bench/throughput.mjs --impl sharp|libvips --photos <dir> [--formats jpg,webp,avif]
//                             [--split | --by-format] [--out <dir>] [--json <file>] [--keep]
//
// The jobs are each plugin's own: gatsby-plugin-sharp makes a job per format, @goatly/image one
// per gatsbyImageData call (all its formats). --formats: the formats of the index page's images
// (the photo pages' are JPEG and WebP, unless --formats leaves them out). --split: a job per
// output, as develop runs them when the browser requests them (both plugins). --by-format: a job
// per format for @goatly/image too, as it made them until it grouped them by call. Prints a JSON
// summary: wall and CPU time, peak RSS, outputs. The outputs are deleted at the end, unless --keep
// (for quality.mjs).
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: {
    impl: { type: "string" },
    photos: { type: "string" },
    formats: { type: "string", default: "jpg,webp,avif" },
    split: { type: "boolean", default: false },
    "by-format": { type: "boolean", default: false },
    out: { type: "string" },
    json: { type: "string" },
    keep: { type: "boolean", default: false },
  },
})
const here = import.meta.dirname
const repo = path.resolve(here, "../../..")
const formats = values.formats.split(",")
const photosDir = path.resolve(values.photos)
const out = path.resolve(values.out ?? path.join(here, "work", `throughput-${values.impl}`))
fs.rmSync(out, { recursive: true, force: true })

/** gatsby-plugin-sharp's attention strategy (sharp.strategy.attention), its default cropFocus */
const ATTENTION = 17

/**
 * the name of each transform's output in its photo's directory: its page, width and format, the
 * same however the outputs are grouped in jobs (quality.mjs compares the outputs by name)
 */
const names = new WeakMap()

/**
 * the transforms of a photo's jobs, grouped as gatsbyImageData groups them: a job per format, or
 * (`byCall`) per call, the index page's and the photo page's
 */
function jobsOf(width, height, byCall) {
  const aspect = width / height
  const sizes = (widths) => [...new Set(widths.map((w) => Math.min(w, width)))]
  const groups = []
  for (const format of formats)
    groups.push({ page: "index", format, widths: sizes([150, 300, 600, 1200]) })
  for (const format of ["jpg", "webp"].filter((f) => formats.includes(f)))
    groups.push({ page: "photo", format, widths: sizes([480, 960]) })
  const jobs = groups.map(({ page, format, widths }) =>
    widths.map((w) => {
      const transform = {
        width: w,
        height: Math.round(w / aspect),
        toFormat: format,
        fit: "cover",
        cropFocus: ATTENTION,
        background: "rgba(0,0,0,0)",
      }
      names.set(transform, `${page}-${w}.${format}`)
      return transform
    }),
  )
  if (!byCall) return jobs
  return [jobs.slice(0, formats.length).flat(), jobs.slice(formats.length).flat()].filter(
    (job) => job.length,
  )
}

async function sharpImpl() {
  const gallery = createRequire(path.join(repo, "examples/gallery/package.json"))
  const gps = path.dirname(gallery.resolve("gatsby-plugin-sharp/package.json"))
  const require = createRequire(path.join(gps, "package.json"))
  const sharp = require("sharp")
  const options = require("./plugin-options.js")
  const { IMAGE_PROCESSING } = require("./gatsby-worker.js")
  options.setPluginOptions({})
  return {
    versions: { sharp: sharp.versions.sharp, vips: sharp.versions.vips, heif: sharp.versions.heif },
    size: async (file) => {
      const { width, height } = await sharp(file).metadata()
      return { width, height }
    },
    run: (file, index, transforms) =>
      IMAGE_PROCESSING({
        inputPaths: [{ path: file }],
        outputDir: path.join(out, String(index)),
        args: {
          operations: transforms.map((t) => ({
            outputPath: names.get(t),
            args: options.healOptions(
              options.getPluginOptions(),
              options.createTransformObject(t),
              "jpg",
            ),
          })),
          pluginOptions: options.getPluginOptions(),
        },
      }),
  }
}

async function libvipsImpl() {
  const dist = path.join(here, "../dist/node")
  const options = await import(path.join(dist, "options.js"))
  const { toNativeOperation } = await import(path.join(dist, "processing.js"))
  const { IMAGE_PROCESSING } = await import(path.join(dist, "gatsby-worker.js"))
  const { loadNative } = await import(path.join(dist, "native.js"))
  options.setPluginOptions({})
  const native = loadNative()
  const info = native.info()
  return {
    versions: { vips: info.vips, threads: info.threads, mmapThreshold: info.mmapThreshold },
    size: (file) => native.metadata(file),
    run: (file, index, transforms) =>
      IMAGE_PROCESSING({
        inputPaths: [file],
        outputDir: path.join(out, String(index)),
        args: {
          operations: transforms.map((t) => ({
            ...toNativeOperation(
              options.healOptions(
                options.getPluginOptions(),
                options.createTransformObject(t),
                "jpg",
              ),
            ),
            outputPath: names.get(t),
          })),
          options: options.nativeOptions(options.getPluginOptions()),
        },
      }),
  }
}

const impl = values.impl === "sharp" ? await sharpImpl() : await libvipsImpl()
const photos = fs
  .readdirSync(photosDir)
  .filter((f) => f.endsWith(".jpg"))
  .sort()
  .map((f) => path.join(photosDir, f))

// the sizes first (gatsby-transformer-sharp reads them before it creates jobs): not measured
const jobs = []
for (const [index, file] of photos.entries()) {
  const { width, height } = await impl.size(file)
  const byCall = values.impl !== "sharp" && !values["by-format"]
  for (const transforms of jobsOf(width, height, byCall)) {
    if (values.split) for (const t of transforms) jobs.push({ file, index, transforms: [t] })
    else jobs.push({ file, index, transforms })
  }
}

const concurrency = Math.max(1, os.availableParallelism())
const cpu = process.cpuUsage()
const start = performance.now()
let next = 0
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++]
      await impl.run(job.file, job.index, job.transforms)
    }
  }),
)
const wall = (performance.now() - start) / 1000
const used = process.cpuUsage(cpu)

const byFormat = {}
let pixels = 0
for (const job of jobs)
  for (const t of job.transforms) {
    const file = path.join(out, String(job.index), names.get(t))
    const size = fs.statSync(file).size // (throws when an output is missing)
    byFormat[t.toFormat] ??= { count: 0, bytes: 0 }
    byFormat[t.toFormat].count++
    byFormat[t.toFormat].bytes += size
    pixels += t.width * t.height
  }
const outputs = Object.values(byFormat).reduce((sum, f) => sum + f.count, 0)
const result = {
  impl: values.impl,
  versions: impl.versions,
  runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
  photos: photos.length,
  jobs: jobs.length,
  outputs,
  formats,
  wallSeconds: Number(wall.toFixed(2)),
  cpuSeconds: Number(((used.user + used.system) / 1e6).toFixed(2)),
  outputsPerSecond: Number((outputs / wall).toFixed(1)),
  outputMegapixelsPerSecond: Number((pixels / 1e6 / wall).toFixed(1)),
  peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
  byFormat,
}
if (values.json) fs.writeFileSync(values.json, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
if (!values.keep) fs.rmSync(out, { recursive: true, force: true })
