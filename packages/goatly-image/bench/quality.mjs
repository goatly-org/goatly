#!/usr/bin/env node
// Compares the outputs of throughput.mjs --keep runs: for each output, its size and its PSNR
// against a reference made from the source by sharp without shortcuts (no shrink-on-load,
// lossless), averaged per implementation and format.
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
      if (reference.info.width !== info.width || reference.info.height !== info.height)
        throw new Error(
          `${file}: ${info.width}×${info.height}, expected ${reference.info.width}×${reference.info.height}`,
        )
      let se = 0
      for (let i = 0; i < data.length; i++) se += (data[i] - reference.data[i]) ** 2
      const psnr = 10 * Math.log10((255 * 255) / (se / data.length))
      const key = `${run.name} ${format}`
      totals[key] ??= { run: run.name, format, count: 0, bytes: 0, psnr: 0 }
      totals[key].count++
      totals[key].bytes += fs.statSync(file).size
      totals[key].psnr += psnr
    }
  }
}
console.log("| implementation | format | outputs | total size | mean PSNR |")
console.log("| --- | --- | ---: | ---: | ---: |")
for (const t of Object.values(totals).sort((a, b) => a.format.localeCompare(b.format)))
  console.log(
    `| ${t.run} | ${t.format} | ${t.count} | ${(t.bytes / 1e6).toFixed(2)} MB | ${(t.psnr / t.count).toFixed(2)} dB |`,
  )
