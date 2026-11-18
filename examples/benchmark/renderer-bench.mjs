#!/usr/bin/env node
// The server renderers alone, without little-gatsby: React 19 (react-dom/server) and TanStack Redact
// (@tanstack/redact/server) render the same table of N elements with renderToPipeableStream, the way
// little-gatsby renders pages. Pass a directory where react/react-dom resolve (the React version of
// this site) and one where @tanstack/redact resolves (this site).
//
//   NODE_ENV=production node renderer-bench.mjs <react-site-dir> <redact-site-dir>
import path from "node:path"
import { Writable } from "node:stream"
import { createRequire } from "node:module"

process.env.NODE_ENV ??= "production"
const [reactSite, redactSite] = process.argv.slice(2).map((dir) => path.resolve(dir))
if (!reactSite || !redactSite) {
  console.error("usage: node renderer-bench.mjs <react-site-dir> <redact-site-dir>")
  process.exit(2)
}
const rreq = createRequire(path.join(reactSite, "package.json"))
const xreq = createRequire(path.join(redactSite, "package.json"))
const React = await import(rreq.resolve("react"))
const ReactServer = await import(rreq.resolve("react-dom/server"))
const Redact = await import(xreq.resolve("@tanstack/redact"))
const RedactServer = await import(xreq.resolve("@tanstack/redact/server"))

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
