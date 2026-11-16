#!/usr/bin/env node
// JavaScript a built site ships: all JS in public/assets, and what the browser loads for a page on
// first visit (its module script plus the modulepreloads in its HTML). Sizes raw, gzip -9 and brotli -11.
//
//   node bundle-size.mjs [--json out.json] <publicDir> [pagePath ...]
//
//   node bundle-size.mjs public / /posts/post-1/ /tags/tag-1/
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"

const argv = process.argv.slice(2)
const jsonAt = argv.indexOf("--json")
const jsonOut = jsonAt === -1 ? undefined : argv.splice(jsonAt, 2)[1]
const [publicDir, ...pages] = argv
if (!publicDir) {
  console.error("usage: node bundle-size.mjs [--json out.json] <publicDir> [pagePath ...]")
  process.exit(2)
}

const sizes = (buf) => ({
  raw: buf.length,
  gzip: zlib.gzipSync(buf, { level: 9 }).length,
  brotli: zlib.brotliCompressSync(buf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  }).length,
})
const add = (a, b) => ({ raw: a.raw + b.raw, gzip: a.gzip + b.gzip, brotli: a.brotli + b.brotli })
const zero = { raw: 0, gzip: 0, brotli: 0 }
const kb = (n) => `${(n / 1024).toFixed(1)} kB`
const fmt = (s) => `${kb(s.raw)} raw, ${kb(s.gzip)} gzip, ${kb(s.brotli)} brotli`

const cache = new Map()
function fileSizes(file) {
  if (!cache.has(file)) cache.set(file, sizes(fs.readFileSync(file)))
  return cache.get(file)
}

const assets = path.join(publicDir, "assets")
const jsFiles = fs.readdirSync(assets).filter((f) => f.endsWith(".js"))
let total = zero
for (const f of jsFiles) total = add(total, fileSizes(path.join(assets, f)))

const result = { publicDir, totalJs: { files: jsFiles.length, ...total }, pages: {} }
console.log(`all JS (${jsFiles.length} files): ${fmt(total)}`)

for (const page of pages) {
  const htmlFile = path.join(
    publicDir,
    page.replace(/^\//, ""),
    page.endsWith(".html") ? "" : "index.html",
  )
  const html = fs.readFileSync(htmlFile, "utf8")
  const urls = new Set()
  for (const m of html.matchAll(/<script type="module" src="([^"]+)"/g)) urls.add(m[1])
  for (const m of html.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)) urls.add(m[1])
  let pageTotal = zero
  const files = []
  for (const url of urls) {
    const file = path.join(publicDir, url.replace(/^\//, ""))
    const s = fileSizes(file)
    pageTotal = add(pageTotal, s)
    files.push({ file: path.basename(file), ...s })
  }
  result.pages[page] = { files, ...pageTotal }
  console.log(`${page} (${files.length} files): ${fmt(pageTotal)}`)
}

if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(result, null, 2))
