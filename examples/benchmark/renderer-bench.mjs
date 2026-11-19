#!/usr/bin/env node
// The server renderers alone, without little-gatsby: React 19 (react-dom/server) and TanStack Redact
// (@tanstack/redact/server) render the same table of N elements with renderToPipeableStream, the way
// little-gatsby renders pages. Both are resolved from a site directory (default: this site, which
// has react, react-dom and @tanstack/redact).
//
//   NODE_ENV=production node renderer-bench.mjs [site-dir]
import path from "node:path"
import { Writable } from "node:stream"
import { createRequire } from "node:module"

process.env.NODE_ENV ??= "production"
const site = path.resolve(process.argv[2] ?? import.meta.dirname)
const req = createRequire(path.join(site, "package.json"))
const React = await import(req.resolve("react"))
const ReactServer = await import(req.resolve("react-dom/server"))
const Redact = await import(req.resolve("@tanstack/redact"))
const RedactServer = await import(req.resolve("@tanstack/redact/server"))

function tree(h, rows) {
  function Cell({ i, j }) {
    return h("td", { className: j % 2 ? "odd" : "even", "data-col": j }, "cell ", i, ":", j)
  }
  function Row({ i }) {
    return h(
      "tr",
      { id: `r${i}` },
      [0, 1, 2].map((j) => h(Cell, { key: j, i, j })),
    )
  }
  return h(
    "main",
    null,
    h("h1", null, "Table with ", rows, " rows"),
    h(
      "table",
      null,
      h(
        "tbody",
        null,
        Array.from({ length: rows }, (_, i) => h(Row, { key: i, i })),
      ),
    ),
  )
}

const renderReact = (el) =>
  new Promise((resolve, reject) => {
    const chunks = []
    const sink = new Writable({
      write(c, _e, cb) {
        chunks.push(c)
        cb()
      },
      final(cb) {
        resolve(Buffer.concat(chunks).toString("utf8"))
        cb()
      },
    })
    const { pipe } = ReactServer.renderToPipeableStream(el, {
      onAllReady: () => pipe(sink),
      onShellError: reject,
    })
  })

const renderRedact = (el) =>
  new Promise((resolve, reject) => {
    const parts = []
    const { pipe } = RedactServer.renderToPipeableStream(el, { onShellError: reject })
    pipe({ write: (c) => void parts.push(c), end: () => resolve(parts.join("")), destroy: reject })
  })

async function bench(render, el, budgetMs) {
  for (let i = 0; i < 5; i++) await render(el)
  const times = []
  const start = performance.now()
  while (performance.now() - start < budgetMs || times.length < 10) {
    const t = performance.now()
    await render(el)
    times.push(performance.now() - t)
  }
  times.sort((a, b) => a - b)
  return times[Math.floor(times.length / 2)]
}

console.log("| elements | React 19 ms | Redact ms | Redact vs React |")
console.log("| ---: | ---: | ---: | ---: |")
for (const rows of [10, 100, 1000, 3000, 10000]) {
  const elements = rows * 4 + 4
  const r = await bench(renderReact, tree(React.createElement, rows), 3000)
  const x = await bench(renderRedact, tree(Redact.createElement, rows), 3000)
  console.log(
    `| ${elements} | ${r.toFixed(3)} | ${x.toFixed(3)} | ${(r / x).toFixed(2)}× ${x < r ? "faster" : "slower"} |`,
  )
}
