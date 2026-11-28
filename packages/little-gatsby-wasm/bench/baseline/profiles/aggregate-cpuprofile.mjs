import fs from "node:fs"
import path from "node:path"
const dir = process.argv[2]
const cat = (url, fn) => {
  if (!url)
    return fn === "(garbage collector)"
      ? "GC"
      : fn === "(idle)" || fn === "(program)"
        ? fn
        : "native/builtin:" + fn
  let m
  if ((m = url.match(/little-gatsby\/(?:packages\/little-gatsby\/)?dist\/(.*?)\.js/)))
    return "lg:" + m[1].replace(/-[A-Za-z0-9_]{6,}$/, "")
  if ((m = url.match(/node_modules\/\.pnpm\/([^/]+?)@/))) return "nm:" + m[1]
  if (url.includes(".cache/page-ssr") || url.includes("render-page")) return "ssr-bundle"
  if (url.startsWith("node:")) return url
  return url.replace(/.*\/little-gatsby\//, "")
}
for (const f of fs
  .readdirSync(dir)
  .filter((f) => f.endsWith(".cpuprofile"))
  .sort()) {
  const p = JSON.parse(fs.readFileSync(path.join(dir, f)))
  const byId = new Map(p.nodes.map((n) => [n.id, n]))
  const self = new Map()
  const dt = p.timeDeltas
  const tot = new Map()
  for (let i = 0; i < p.samples.length; i++) {
    const n = byId.get(p.samples[i])
    const k = cat(n.callFrame.url, n.callFrame.functionName)
    tot.set(k, (tot.get(k) || 0) + (dt[i] || 0))
  }
  const all = [...tot.values()].reduce((a, b) => a + b, 0)
  console.log(`\n== ${f} total ${(all / 1e6).toFixed(1)}s`)
  for (const [k, v] of [...tot].sort((a, b) => b[1] - a[1]).slice(0, 28))
    console.log(
      `${(v / 1e6).toFixed(2).padStart(7)}s ${((100 * v) / all).toFixed(1).padStart(5)}% ${k}`,
    )
}
