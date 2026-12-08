#!/usr/bin/env node
// Generates the source photos of the image benchmarks: camera-sized JPEGs with the statistics of
// photos, i.e. detail at every scale (fractal noise with a 1/f spectrum, more of it in luminance
// than in color), over the shapes of examples/gallery's photos (for edges and flat areas). Each
// photo is different, and they are the same on every machine. Uses sharp (examples/gallery's).
//
//   node bench/generate.mjs [--photos 100] [--out bench/work/photos-100]
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Worker, isMainThread, workerData } from "node:worker_threads"

const here = import.meta.dirname
const repo = path.resolve(here, "../../..")

export function loadSharp() {
  const gallery = createRequire(path.join(repo, "examples/gallery/package.json"))
  return createRequire(gallery.resolve("gatsby-plugin-sharp"))("sharp")
}

/** camera sizes: 12 MP (4:3, landscape and portrait), 24 MP (3:2) and 6 MP (3:2) */
const SIZES = [
  [4032, 3024],
  [6000, 4000],
  [3024, 4032],
  [3000, 2000],
]

/** a deterministic pseudo-random number generator (mulberry32) */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** writes `count` photos to `out` (unless it has them already), on all CPUs; returns `out` */
export async function generate(count, out = path.join(here, "work", `photos-${count}`)) {
  loadSharp() // (in the main thread before the workers)
  fs.mkdirSync(out, { recursive: true })
  const done = fs.readdirSync(out).filter((f) => f.endsWith(".jpg")).length
  if (done === count) return out
  for (const file of fs.readdirSync(out)) fs.rmSync(path.join(out, file))
  const jobs = Math.min(count, os.availableParallelism())
  await Promise.all(
    Array.from(
      { length: jobs },
      (_, part) =>
        new Promise((resolve, reject) => {
          const worker = new Worker(new URL(import.meta.url), {
            workerData: { count, out, part, jobs },
          })
          worker.on("error", reject)
          worker.on("exit", (code) => (code ? reject(new Error(`exit code ${code}`)) : resolve()))
        }),
    ),
  )
  const files = fs.readdirSync(out).filter((f) => f.endsWith(".jpg"))
  const bytes = files.reduce((sum, f) => sum + fs.statSync(path.join(out, f)).size, 0)
  console.log(`${count} photos in ${out} (${(bytes / count / 1e6).toFixed(1)} MB each on average)`)
  return out
}

async function photo(sharp, i, out) {
  const sources = ["dawn", "dusk", "forest", "sea"].map((name) =>
    path.join(repo, "examples/gallery/content/photos", `${name}.jpg`),
  )
  const rand = random(i + 1)
  const [width, height] = SIZES[i % SIZES.length]
  const source = sharp(sources[i % sources.length])
  const { width: sw, height: sh } = await source.metadata()
  // a crop of 60–100% of the source, in the target's aspect ratio
  const aspect = width / height
  const scale = 0.6 + 0.4 * rand()
  let cw = Math.round(sw * scale)
  let ch = Math.round(cw / aspect)
  if (ch > sh) {
    ch = Math.round(sh * scale)
    cw = Math.round(ch * aspect)
  }
  const left = Math.floor(rand() * (sw - cw + 1))
  const top = Math.floor(rand() * (sh - ch + 1))
  let image = sharp(sources[i % sources.length]).extract({ left, top, width: cw, height: ch })
  if (rand() < 0.5) image = image.flop()
  const shapes = await image
    .modulate({ hue: Math.round(rand() * 60 - 30), saturation: 0.8 + 0.4 * rand() })
    .resize(width, height, { kernel: "lanczos3" })
    .raw()
    .toBuffer()
  // fractal noise: octaves of noise, each twice as coarse as the last and about as strong (a
  // natural image's energy is about the same in each octave: its spectrum falls with 1/f)
  const pixels = width * height
  const field = new Float32Array(pixels * 3)
  for (let octave = 0; octave < 9; octave++) {
    const div = 2 ** octave
    const color = octave >= 4 // fine detail in luminance only, color in coarse octaves
    const noise = await sharp({
      create: {
        width: Math.ceil(width / div) + 2,
        height: Math.ceil(height / div) + 2,
        channels: 3,
        noise: { type: "gaussian", mean: 128, sigma: 40 },
      },
    })
      .resize(width, height, { kernel: octave ? "cubic" : "nearest", fit: "fill" })
      .raw()
      .toBuffer()
    const amp = 1.15 ** octave
    for (let p = 0, q = 0; p < pixels; p++, q += 3) {
      if (color) {
        const v = (noise[q] - 128) * amp
        field[q] += v + (noise[q + 1] - 128) * amp * 0.5
        field[q + 1] += v
        field[q + 2] += v + (noise[q + 2] - 128) * amp * 0.5
      } else {
        const v = (noise[q] - 128) * amp
        field[q] += v
        field[q + 1] += v
        field[q + 2] += v
      }
    }
  }
  let sum = 0
  let sq = 0
  for (let p = 0; p < field.length; p += 97) {
    sum += field[p]
    sq += field[p] * field[p]
  }
  const n = Math.ceil(field.length / 97)
  const mean = sum / n
  const k = 48 / Math.sqrt(sq / n - mean * mean)
  const out8 = Buffer.allocUnsafe(pixels * 3)
  for (let p = 0; p < out8.length; p++)
    out8[p] = Math.max(0, Math.min(255, 0.55 * shapes[p] + 0.45 * (128 + (field[p] - mean) * k)))
  const file = path.join(out, `photo-${String(i + 1).padStart(4, "0")}.jpg`)
  await sharp(out8, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90, chromaSubsampling: "4:2:0" })
    .toFile(file)
}

if (!isMainThread && workerData?.out) {
  const sharp = loadSharp()
  const { count, out, part, jobs } = workerData
  for (let i = part; i < count; i += jobs) await photo(sharp, i, out)
}

if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({
    options: { photos: { type: "string", default: "100" }, out: { type: "string" } },
  })
  await generate(Number(values.photos), values.out && path.resolve(values.out))
}
