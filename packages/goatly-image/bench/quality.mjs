#!/usr/bin/env node
// Compares the outputs of throughput.mjs --keep runs: for each output, its size, its PSNR (RGB) and
// its SSIM (luma, 8×8 windows every 4 pixels) against a reference made from the source by sharp
// without shortcuts (no shrink-on-load, lossless), averaged per implementation and format.
//
//   node bench/quality.mjs --photos <dir> <name>=<outputs dir> [<name>=<outputs dir>...]
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { loadSharp } from "./generate.mjs"

const { values, positionals } = parseArgs({
  options: { photos: { type: "string" } },
  allowPositionals: true,
})
const sharp = loadSharp()
const photos = fs
  .readdirSync(values.photos)
  .filter((f) => f.endsWith(".jpg"))
  .sort()
  .map((f) => path.join(values.photos, f))
const runs = positionals.map((p) => {
  const at = p.indexOf("=")
  return { name: p.slice(0, at), dir: path.resolve(p.slice(at + 1)) }
})

async function pixels(input, width, height, reference) {
  const image = reference
    ? sharp(input, { failOn: "none" }).resize(width, height, {
        fit: "cover",
        position: sharp.strategy.attention,
        fastShrinkOnLoad: false,
      })
    : sharp(input)
  return image.removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true })
}

/** the luma (BT.601) of RGB pixels */
function luma(data, width, height) {
  const y = new Float64Array(width * height)
  for (let i = 0; i < y.length; i++)
    y[i] = 0.299 * data[i * 3] + 0.587 * data[i * 3 + 1] + 0.114 * data[i * 3 + 2]
  return y
}

/** the mean SSIM of two luma planes, over 8×8 windows every 4 pixels */
function ssim(a, b, width, height) {
  const C1 = (0.01 * 255) ** 2
  const C2 = (0.03 * 255) ** 2
  const N = 8
  let sum = 0
  let windows = 0
  for (let y0 = 0; y0 + N <= height; y0 += 4)
    for (let x0 = 0; x0 + N <= width; x0 += 4) {
      let sa = 0,
        sb = 0,
        saa = 0,
        sbb = 0,
        sab = 0
      for (let y = y0; y < y0 + N; y++)
        for (let x = x0; x < x0 + N; x++) {
          const va = a[y * width + x]
          const vb = b[y * width + x]
          sa += va
          sb += vb
          saa += va * va
          sbb += vb * vb
          sab += va * vb
        }
      const n = N * N
      const ma = sa / n
      const mb = sb / n
      const va = saa / n - ma * ma
      const vb = sbb / n - mb * mb
      const cov = sab / n - ma * mb
      sum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2))
      windows++
    }
  return sum / windows
}

const totals = {}
const outputs = fs.readdirSync(path.join(runs[0].dir, "0")).sort()
for (const [index, photo] of photos.entries()) {
  for (const name of outputs) {
    const format = path.extname(name).slice(1)
    let reference
    for (const run of runs) {
      const file = path.join(run.dir, String(index), name)
      const { data, info } = await pixels(file)
      reference ??= await pixels(photo, info.width, info.height, true)
      reference.luma ??= luma(reference.data, info.width, info.height)
      if (reference.info.width !== info.width || reference.info.height !== info.height)
        throw new Error(
          `${file}: ${info.width}×${info.height}, expected ${reference.info.width}×${reference.info.height}`,
        )
      let se = 0
      for (let i = 0; i < data.length; i++) se += (data[i] - reference.data[i]) ** 2
      const psnr = 10 * Math.log10((255 * 255) / (se / data.length))
      const key = `${run.name} ${format}`
      totals[key] ??= { run: run.name, format, count: 0, bytes: 0, psnr: 0, ssim: 0 }
      totals[key].count++
      totals[key].bytes += fs.statSync(file).size
      totals[key].psnr += psnr
      totals[key].ssim += ssim(
        luma(data, info.width, info.height),
        reference.luma,
        info.width,
        info.height,
      )
    }
  }
}
console.log("| implementation | format | outputs | total size | mean PSNR | mean SSIM |")
console.log("| --- | --- | ---: | ---: | ---: | ---: |")
for (const t of Object.values(totals).sort((a, b) => a.format.localeCompare(b.format)))
  console.log(
    `| ${t.run} | ${t.format} | ${t.count} | ${(t.bytes / 1e6).toFixed(2)} MB | ${(t.psnr / t.count).toFixed(2)} dB | ${(t.ssim / t.count).toFixed(4)} |`,
  )
