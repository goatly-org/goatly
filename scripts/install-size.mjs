#!/usr/bin/env node
// Measures a fresh `npm install` of the latest Gatsby 5 and of the latest goatly on npm, and writes
// the result to everything that shows it: the chart in the READMEs (docs/images/install-size), the
// text next to it, docs/benchmarks.md, and the website's data (www/src/data/install-size.json).
//
//   node scripts/install-size.mjs                  measures and writes
//   node scripts/install-size.mjs measure <file>   only measures, into a JSON file
//       --package <file>  the tarball of goatly to install (`pnpm pack`), for one not on npm yet
//       --reuse <file>    an earlier measurement: Gatsby's numbers are taken from it if it is of
//                         the same day, npm and platform (installing Gatsby takes minutes)
//   node scripts/install-size.mjs write <file>     only writes, from that file
//
// The Version workflow (.github/workflows/version.yml) runs it for the release pull request
// ("Install size" in CONTRIBUTING.md), with `measure` and `write` in two jobs: the packages' install
// scripts run in the first one, so `write` takes nothing from it but numbers and versions (parse).
//
// Node and npm only: no dependencies.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

const root = path.join(import.meta.dirname, "..")
export const dataFile = "www/src/data/install-size.json"

const number = (value) => value.toLocaleString("en-US")
const megabytes = ({ bytes }) => `${number(Math.round(bytes / 1e6))} MB`
const day = (date, month) =>
  new Date(date).toLocaleDateString("en-GB", {
    day: "numeric",
    month,
    year: "numeric",
    timeZone: "UTC",
  })

/** The measurement in a JSON text. Throws unless each value is one that `measure` writes. */
export function parse(text) {
  const data = JSON.parse(text)
  const string = (value, pattern) => {
    if (typeof value !== "string" || !pattern.test(value)) {
      throw new Error(`install size: unexpected value ${JSON.stringify(value)}`)
    }
    return value
  }
  const count = (value, min) => {
    if (!Number.isSafeInteger(value) || value < min) {
      throw new Error(`install size: unexpected number ${JSON.stringify(value)}`)
    }
    return value
  }
  const install = (value) => ({
    // (no prereleases)
    version: string(value?.version, /^\d+\.\d+\.\d+$/),
    packages: count(value.packages, 1),
    bytes: count(value.bytes, 1),
    vulnerabilities: count(value.vulnerabilities, 0),
  })
  return {
    date: string(data.date, /^\d{4}-\d{2}-\d{2}$/),
    npm: string(data.npm, /^\d+\.\d+$/),
    platform: string(data.platform, /^[A-Za-z]+ [a-z0-9]+$/),
    gatsby: install(data.gatsby),
    goatly: install(data.goatly),
  }
}

const themes = {
  light: {
    text: "#191919",
    muted: "#666666",
    axis: "#c2c2c2",
    gatsby: "#6a4ce2",
    goatly: "#f2a600",
  },
  dark: {
    text: "#efefef",
    muted: "#9c9c9c",
    axis: "#474747",
    gatsby: "#9887ef",
    goatly: "#d28e05",
  },
}

const round = (value) => Math.round(value * 10) / 10

// a bar from the axis at `x`, with its right corners rounded
function bar(x, y, width, color) {
  const r = Math.min(4, width / 2)
  const [inner, end] = [round(x + width - r), round(x + width)]
  const [top, bottom] = [round(y + r), round(y + 20 - r)]
  return `  <path d="M${x} ${y}H${inner}Q${end} ${y} ${end} ${top}V${bottom}Q${end} ${y + 20} ${inner} ${y + 20}H${x}Z" fill="${color}"/>\n`
}

/** The chart, for the "light" or the "dark" theme. */
export function chart(data, theme) {
  const colors = themes[theme]
  const { gatsby, goatly } = data
  const column = (x, title, key, format, less) => {
    const max = Math.max(gatsby[key], goatly[key], 1)
    const row = (name, y) => {
      const value = data[name][key]
      const width = (132 * value) / max
      const ratio = name === "goatly" && value > 0 ? Math.round(gatsby[key] / value) : 0
      const note = ratio > 1 ? `<tspan class="s"> · ${ratio}× ${less}</tspan>` : ""
      return (
        (value > 0 ? bar(x + 1, y, width, colors[name]) : "") +
        `  <text x="${round(x + 1 + width + 6)}" y="${y + 14.5}" class="v">${format(data[name])}${note}</text>\n`
      )
    }
    return (
      `  <text x="${x}" y="18" class="h">${title}</text>\n` +
      row("gatsby", 32) +
      row("goatly", 60) +
      `  <path d="M${x + 0.5} 28V84" stroke="${colors.axis}" stroke-width="1"/>\n`
    )
  }
  const described = (name) =>
    `${name === "gatsby" ? "Gatsby" : name} ${data[name].version}: ${number(data[name].packages)} packages, ${megabytes(data[name])}, ${number(data[name].vulnerabilities)}`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 124" width="760" height="124" role="img" aria-labelledby="t d">
<title id="t">Install size: Gatsby ${gatsby.version} vs goatly ${goatly.version}</title>
<desc id="d">Fresh npm install with react@18 and react-dom@18 on ${data.platform}. ${described("gatsby")} npm audit vulnerabilities. ${described("goatly")} vulnerabilities.</desc>
<style>
  text { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif; font-size: 13px; fill: ${colors.text}; }
  .h { font-size: 12px; font-weight: 600; fill: ${colors.muted}; }
  .r { font-weight: 600; }
  .v { font-variant-numeric: tabular-nums; }
  .s { fill: ${colors.muted}; }
  .f { font-size: 11px; fill: ${colors.muted}; }
</style>
  <text x="112" y="46.5" class="r" text-anchor="end">Gatsby ${gatsby.version}</text>
  <text x="112" y="74.5" class="r" text-anchor="end">goatly ${goatly.version}</text>
${column(128, "Packages installed", "packages", (i) => number(i.packages), "fewer")}${column(344, "Size of node_modules", "bytes", megabytes, "smaller")}${column(560, "Vulnerabilities (npm audit)", "vulnerabilities", (i) => number(i.vulnerabilities), "fewer")}  <text x="112" y="112" class="f" text-anchor="end">Measured</text>
  <text x="128" y="112" class="f">${day(data.date, "short")} · fresh npm install with react@18 and react-dom@18 · npm ${data.npm} · ${data.platform}</text>
</svg>
`
}

// the table in docs/benchmarks.md, aligned like oxfmt does
function table({ gatsby, goatly }) {
  const rows = [
    ["", `Gatsby ${gatsby.version}`, `goatly ${goatly.version}`],
    ["Packages installed", number(gatsby.packages), number(goatly.packages)],
    ["Size", megabytes(gatsby), megabytes(goatly)],
    ["Vulnerabilities", number(gatsby.vulnerabilities), number(goatly.vulnerabilities)],
  ]
  const widths = [0, 1, 2].map((i) => Math.max(...rows.map((row) => row[i].length)))
  const line = ([name, ...values]) =>
    `| ${name.padEnd(widths[0])} | ${values.map((v, i) => v.padStart(widths[i + 1])).join(" | ")} |\n`
  const rule = `| ${"-".repeat(widths[0])} | ${[1, 2].map((i) => `${"-".repeat(widths[i] - 1)}:`).join(" | ")} |\n`
  return line(rows[0]) + rule + rows.slice(1).map(line).join("")
}

const readme = [
  [
    /^- \*\*Install size:\*\* .*$/m,
    ({ gatsby, goatly }) =>
      `- **Install size:** An install has ${number(goatly.packages)} packages instead of ${number(gatsby.packages)}.`,
  ],
  [
    /alt="A fresh npm install [^"]*"/,
    ({ gatsby, goatly }) =>
      `alt="A fresh npm install with React 18: Gatsby ${gatsby.version} installs ${number(gatsby.packages)} packages, ${megabytes(gatsby)}, with ${number(gatsby.vulnerabilities)} npm audit vulnerabilities; goatly ${goatly.version} installs ${number(goatly.packages)} packages, ${megabytes(goatly)}, with ${number(goatly.vulnerabilities)} vulnerabilities."`,
  ],
]

// the text that names the numbers: file → [pattern, replacement][]
const texts = {
  "README.md": readme,
  "packages/goatly/README.md": readme,
  "docs/benchmarks.md": [
    [
      /[\d,]+ packages and [\d,]+ MB with Gatsby, [\d,]+ and [\d,]+ MB with goatly *(?= \|)/,
      ({ gatsby, goatly }, match) =>
        `${number(gatsby.packages)} packages and ${megabytes(gatsby)} with Gatsby, ${number(goatly.packages)} and ${megabytes(goatly)} with goatly`.padEnd(
          match.length,
        ),
    ],
    [
      /(?<=shows the newest run, of ).+:\n\n(?:\|.*\n)+/,
      (data) => `${day(data.date, "long")}:\n\n${table(data)}`,
    ],
  ],
}

/** The files that show the measurement: path → content, with the texts of the files in `dir`. */
export function files(data, dir = root) {
  const result = { [dataFile]: `${JSON.stringify(data, null, 2)}\n` }
  for (const theme of Object.keys(themes)) {
    result[`docs/images/install-size/install-size-${theme}.svg`] = chart(data, theme)
  }
  for (const [file, replacements] of Object.entries(texts)) {
    let text = fs.readFileSync(path.join(dir, file), "utf8")
    for (const [pattern, replacement] of replacements) {
      if (!pattern.test(text)) throw new Error(`${file}: no ${pattern} to write the numbers to`)
      text = text.replace(pattern, (match) => replacement(data, match))
    }
    result[file] = text
  }
  return result
}

// npm's JSON output (npm audit fails when it finds vulnerabilities: the output tells)
function npm(args, cwd) {
  const { stdout, stderr, error } = spawnSync("npm", [...args, "--json"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    // (npm is a .cmd file on Windows)
    shell: process.platform === "win32",
  })
  if (error) throw error
  const result = stdout.trim() ? JSON.parse(stdout) : undefined
  if (result === undefined || result.error) throw new Error(`npm ${args.join(" ")}: ${stderr}`)
  return result
}

// `spec`: what to install as the package `name`, such as "goatly@latest" or the path of a tarball
function install(name, spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `install-size-${name}-`))
  try {
    fs.writeFileSync(path.join(dir, "package.json"), '{ "name": "install-size", "private": true }')
    const { added } = npm(["install", spec, "react@18", "react-dom@18"], dir)
    const modules = path.join(dir, "node_modules")
    let bytes = 0
    for (const entry of fs.readdirSync(modules, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) bytes += fs.statSync(path.join(entry.parentPath, entry.name)).size
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(modules, name, "package.json"), "utf8"))
    const vulnerabilities = npm(["audit"], dir).metadata.vulnerabilities.total
    return { version: manifest.version, packages: added, bytes, vulnerabilities }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Gatsby's numbers of the measurement `earlier`, if it is of the same day, npm and platform. */
export function reusable(earlier, { date, npm, platform }) {
  const same = earlier.date === date && earlier.npm === npm && earlier.platform === platform
  return same ? earlier.gatsby : undefined
}

function measure(tarball, earlier) {
  const platform = { linux: "Linux", darwin: "macOS", win32: "Windows" }[process.platform]
  const setup = {
    date: new Date().toISOString().slice(0, 10),
    npm: npm(["version"], os.tmpdir()).npm.split(".").slice(0, 2).join("."),
    platform: `${platform} ${process.arch}`,
  }
  return parse(
    JSON.stringify({
      ...setup,
      gatsby: (earlier && reusable(earlier, setup)) ?? install("gatsby", "gatsby@5"),
      // (a prerelease has the dist-tag `next`)
      goatly: install("goatly", tarball ? path.resolve(tarball) : "goatly@latest"),
    }),
  )
}

function write(data) {
  for (const [file, content] of Object.entries(files(data))) {
    fs.writeFileSync(path.join(root, file), content)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    options: { package: { type: "string" }, reuse: { type: "string" } },
    allowPositionals: true,
  })
  const [command, file, ...rest] = positionals
  const read = (name) => parse(fs.readFileSync(name, "utf8"))
  if (command === undefined) write(measure())
  else if (command === "measure" && file && rest.length === 0) {
    const data = measure(values.package, values.reuse && read(values.reuse))
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
  } else if (command === "write" && file && rest.length === 0) {
    write(read(file))
  } else {
    console.error("usage: node scripts/install-size.mjs [measure <file> | write <file>]")
    process.exit(1)
  }
}
