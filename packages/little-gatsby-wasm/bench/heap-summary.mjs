#!/usr/bin/env node
// Groups heap-analyze.mjs results into the structures the spike crates replace and those that stay
// JS, per snapshot, in MB and bytes per node / per page. Prints Markdown tables.
//   node heap-summary.mjs <manifest.json> [--json out.json]
// manifest: [{ "file": "<heap-analyze --json output>", "scale": "100k", "nodes": 95227,
//              "pages": 100003, "when": "cold, main, end of createPages" }, ...]
import fs from "node:fs"
const [manifestFile] = process.argv.slice(2)
const jsonOut = process.argv.includes("--json")
  ? process.argv[process.argv.indexOf("--json") + 1]
  : undefined
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"))

/** [category, crate or "stays JS", test(label, class)] in order: the first match wins */
export const CATEGORIES = [
  [
    "logfile index Maps (addresses, byType, parents, digests, owners, changed/appended)",
    "lg-node-index",
    (l) =>
      /^LogFileDataStore\.(addresses|byType|parents|digests|owners|ownerNames|typeIndexes|changed|appended|types)$/.test(
        l,
      ),
  ],
  [
    "node-change digests (redux/node-changes nodeChanges)",
    "lg-node-index / lg-incremental",
    (l) => /^nodeChanges$/.test(l),
  ],
  [
    "query-engine slim sets / lazy views / result caches",
    "lg-columns",
    (l) =>
      /^(slimSets|lazyViewCache|lazyIdsCache|lazyIndexCache|lazyResultCache|indexCache|nodesCache|viewCache|resultCache|ResultCache.*)$/.test(
        l,
      ),
  ],
  [
    "QueryState (nextQueries.pages/.nodes: per-page deps, node → pages)",
    "lg-incremental",
    (l) => /^nextQueries(\.|$)/.test(l),
  ],
  [
    "HtmlState (previous.pages, nextState.pages) + queryHashes",
    "lg-incremental",
    (l) => /^(previous|nextState|previousState)(\.|$)|^queryHashes$|^render\.digests$/.test(l),
  ],
  ["state.pages (page objects, context, paths)", "stays JS", (l) => /^state\.pages$/.test(l)],
  ["other redux state (components, nodesTouched, …)", "stays JS", (l) => /^state(\.|$)/.test(l)],
  ["NodeCache (decoded full nodes, msgpackr)", "stays JS", (l) => /^NodeCache/.test(l)],
  ["page-phase queue (queries, items)", "stays JS", (l) => /^(queries|items)$/.test(l)],
  [
    "logfile I/O buffers (Buffer: writeBuffer, pendingBytes, window)",
    "stays JS",
    (l, c) => /^(Buffer|LogFileDataStore.*|PendingBytes.*)$/.test(l),
  ],
  ["a dependency's WebAssembly.Memory (16 MB)", "stays JS", (l) => /^Memory$|^E\$1/.test(l)],
]
const rows = []
for (const m of manifest) {
  const r = JSON.parse(fs.readFileSync(m.file, "utf8"))
  const cats = new Map(
    CATEGORIES.map(([name, crate]) => [name, { name, crate, MB: 0, labels: [] }]),
  )
  let other = r.unownedMB
  for (const o of r.owned) {
    const cat = CATEGORIES.find(([, , test]) => test(o.label, o.class))
    if (!cat) {
      other += o.ownedMB
      continue
    }
    const c = cats.get(cat[0])
    c.MB += o.ownedMB
    if (o.ownedMB >= 0.5) c.labels.push(`${o.label} ${o.ownedMB.toFixed(1)}`)
  }
  rows.push({ ...m, heapMB: r.totalSelfMB, cats: [...cats.values()], otherMB: other })
}
const fmt = (mb, n) =>
  mb < 0.05 ? "–" : `${mb.toFixed(1)} MB · ${Math.round((mb * 1048576) / n)} B`
const out = []
for (const row of rows) {
  out.push(
    `\n#### ${row.scale} ${row.when} — live heap ${row.heapMB.toFixed(0)} MB (${row.nodes.toLocaleString("en")} nodes, ${row.pages.toLocaleString("en")} pages)\n`,
  )
  out.push("| structure | replaced by | MB | B/node | B/page | parts (MB) |")
  out.push("| --- | --- | ---: | ---: | ---: | --- |")
  for (const c of row.cats) {
    if (c.MB < 0.05) continue
    out.push(
      `| ${c.name} | ${c.crate} | ${c.MB.toFixed(1)} | ${Math.round((c.MB * 1048576) / row.nodes)} | ${Math.round((c.MB * 1048576) / row.pages)} | ${c.labels.join(", ")} |`,
    )
  }
  const replaced = row.cats.filter((c) => c.crate.startsWith("lg-")).reduce((a, c) => a + c.MB, 0)
  out.push(
    `| other (code, module sources, closures, small structures) | stays JS | ${row.otherMB.toFixed(1)} | ${Math.round((row.otherMB * 1048576) / row.nodes)} | ${Math.round((row.otherMB * 1048576) / row.pages)} | |`,
  )
  out.push(
    `| **sum replaced by crates** | | **${replaced.toFixed(1)}** | **${Math.round((replaced * 1048576) / row.nodes)}** | **${Math.round((replaced * 1048576) / row.pages)}** | ${((100 * replaced) / row.heapMB).toFixed(0)}% of the live heap |`,
  )
}
console.log(out.join("\n"))
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(rows, null, 1))
