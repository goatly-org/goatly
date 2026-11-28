import fs from "node:fs"
import path from "node:path"
const root = process.argv[2]
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "")
const out = {}
for (const label of fs.readdirSync(root).sort()) {
  const D = path.join(root, label)
  if (!fs.statSync(D).isDirectory()) continue
  out[label] = {}
  for (const sc of ["cold", "warm", "post", "template"]) {
    const name = `api-node-${sc}-1`
    const jf = path.join(D, `${name}.json`)
    if (!fs.existsSync(jf)) continue
    const m = JSON.parse(fs.readFileSync(jf, "utf8"))
    const log = strip(fs.readFileSync(path.join(D, `${name}.log`), "utf8"))
    const r = { wall: m.wallSeconds, pss: m.peakPssMB, anon: m.peakAnonMB }
    let x
    if ((x = /success run page queries and build static HTML - ([\d.]+)s - (.*)/.exec(log))) {
      r.pagePhase = +x[1]
      r.pageDetail = x[2]
    }
    if ((x = /├─ run page queries - ([\d.]+)s.*?- (.*)/.exec(log))) {
      r.queries = +x[1]
      r.queriesDetail = x[2]
    }
    if ((x = /success run page queries - ([\d.]+)s - (.*)/.exec(log))) {
      r.mainQueries = +x[1]
      r.mainQueriesDetail = x[2]
    }
    if ((x = /Done building (\d+) pages in ([\d.]+)s/.exec(log))) r.done = `${x[1]} pages ${x[2]}s`
    r.wasm = log
      .split("\n")
      .filter((l) => /wasm-data|WASM data|WASM_DATA/.test(l))
      .map((l) => l.trim())
      .slice(0, 12)
    r.workersLines = log
      .split("\n")
      .filter((l) => /query workers:|out of memory|heap/i.test(l))
      .map((l) => l.trim())
      .slice(0, 8)
    // peak phase
    const tlf = path.join(D, `${name}.timeline.json`),
      stf = path.join(D, `${name}.stamped.json`)
    if (fs.existsSync(tlf)) {
      const tl = JSON.parse(fs.readFileSync(tlf, "utf8"))
      const peak = tl.reduce((a, b) => (b.pssMB > a.pssMB ? b : a))
      r.peakAt = +(peak.t / 1000).toFixed(1)
      const st = JSON.parse(fs.readFileSync(stf, "utf8"))
      const lines = []
      for (const [t, chunk] of st)
        for (const l of strip(chunk).split("\n")) if (l.trim()) lines.push([t, l.trim()])
      const after = lines.find(([t, l]) => t >= peak.t && /^success /.test(l))
      r.peakPhase = after ? after[1].replace(/^success /, "").replace(/ - [\d.]+s.*/, "") : "end"
    }
    const gf = path.join(D, `${name}.governor.csv`)
    if (fs.existsSync(gf)) {
      const per = {}
      let maxSum = 0,
        maxWorkers = 0
      for (const row of fs.readFileSync(gf, "utf8").trim().split("\n")) {
        const cols = row.split(",")
        const ws = (cols[12] || "").split(" ").filter(Boolean)
        let sum = 0
        for (const w of ws) {
          const [id, , h] = w.split(":")
          const hv = parseFloat(h)
          per[id] = Math.max(per[id] ?? 0, hv)
          sum += hv
        }
        maxSum = Math.max(maxSum, sum)
        maxWorkers = Math.max(maxWorkers, +cols[9])
      }
      r.workerHeapMax = per
      r.workerHeapSumMax = maxSum
      r.maxWorkers = maxWorkers
    }
    out[label][sc] = r
  }
}
console.log(JSON.stringify(out, null, 1))
