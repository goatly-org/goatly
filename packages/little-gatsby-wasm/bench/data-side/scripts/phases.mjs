import fs from "node:fs"
const [D, name] = process.argv.slice(2)
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "")
const tl = JSON.parse(fs.readFileSync(`${D}/${name}.timeline.json`))
const st = JSON.parse(fs.readFileSync(`${D}/${name}.stamped.json`))
const ends = []
for (const [t, c] of st)
  for (const l of strip(c).split("\n")) {
    const m = /^success (.+?) - ([\d.]+)s/.exec(l.trim())
    if (m) ends.push([t, m[1]])
  }
ends.push([Infinity, "(after: save caches/exit)"])
let prev = 0
const rows = []
for (const [t, step] of ends) {
  const seg = tl.filter((s) => s.t >= prev && s.t < t)
  if (seg.length)
    rows.push(
      `${step.slice(0, 45).padEnd(46)} ${(prev / 1000).toFixed(1).padStart(6)}-${(Math.min(t, tl.at(-1).t) / 1000).toFixed(1).padStart(6)}s  max PSS ${Math.max(...seg.map((s) => s.pssMB))}`,
    )
  prev = t
}
console.log(rows.join("\n"))
