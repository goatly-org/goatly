#!/usr/bin/env node
// The server renderers alone, without goatly: React 19 (react-dom/server) and TanStack Redact
// (@tanstack/redact/server) render the same table of N elements with renderToPipeableStream, the way
// goatly renders pages, and Preact with preact-render-to-string's renderToStringAsync, the way
// @goatly/preact renders them. All are resolved from a site directory (default: this site, which
// has react, react-dom, @tanstack/redact, preact and preact-render-to-string).
//
//   NODE_ENV=production node renderer-bench.mjs [site-dir]
//
// ROWS=10,100,1000 renders tables of these numbers of rows (default: 10,100,1000,3000,10000).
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
const Preact = await import(req.resolve("preact"))
const PreactServer = await import(req.resolve("preact-render-to-string"))
// (its CommonJS build, which Node imports without this named export)
const renderToStringAsync =
  PreactServer.renderToStringAsync ?? PreactServer.default.renderToStringAsync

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

const renderPreact = async (el) => renderToStringAsync(el)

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

const vs = (react, other) => `${(react / other).toFixed(2)}× ${other < react ? "faster" : "slower"}`
const sizes = (process.env.ROWS ?? "10,100,1000,3000,10000").split(",").map(Number)
console.log(
  "| elements | React 19 ms | Redact ms | Preact ms | Redact vs React | Preact vs React |",
)
console.log("| ---: | ---: | ---: | ---: | ---: | ---: |")
for (const rows of sizes) {
  const elements = rows * 4 + 4
  const r = await bench(renderReact, tree(React.createElement, rows), 3000)
  const x = await bench(renderRedact, tree(Redact.createElement, rows), 3000)
  const p = await bench(renderPreact, tree(Preact.h, rows), 3000)
  console.log(
    `| ${elements} | ${r.toFixed(3)} | ${x.toFixed(3)} | ${p.toFixed(3)} | ${vs(r, x)} | ${vs(r, p)} |`,
  )
}
