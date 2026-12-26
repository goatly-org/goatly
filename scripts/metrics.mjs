// Measures the code of the repository: the JavaScript that a site sends to the browser, the lines of
// source and test code, and the complexity of the functions ("Code metrics" in CONTRIBUTING.md).
//
//   pnpm build && pnpm metrics [--root <dir>] [--json <file>] [--base <file>] [--badges <dir>]
//
//   --root    the checkout to measure, installed and built (default: this one)
//   --json    writes the measurement to a file, for --base
//   --base    compares with the measurement in a file. On GitHub Actions, what got worse is also
//             printed as warnings. It never fails: the numbers inform a review, they don't block it.
//   --badges  writes the JSON files of the README's badges (https://shields.io/badges/endpoint-badge)
//
// The report is Markdown, on stdout. .github/workflows/metrics.yml compares a pull request with its
// base branch, and pages.yml publishes the badges with the website.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

const REPO = path.resolve(import.meta.dirname, "..")

// the default of ESLint's complexity rule
const MAX_COMPLEXITY = 20
// growth of the first-load JavaScript that is worth a warning, in bytes of gzip
const MAX_BUNDLE_GROWTH = 1024
// GitHub shows 10 warnings of a step
const MAX_WARNINGS = 10

/** "core" (the goatly package), "packages" (the @goatly ones), "tests", or undefined: not counted */
export function categoryOf(file) {
  const [, name, rest] =
    /^packages\/([^/]+)\/(.+\.(?:[cm]?[jt]s|[jt]sx|rs))$/.exec(file) ??
    /^(scripts)\/(test\/.+\.ts)$/.exec(file) ??
    []
  if (!name) return undefined
  // (fixtures are sites that the tests build, not test code)
  if (rest.startsWith("test/")) return rest.startsWith("test/fixtures/") ? undefined : "tests"
  // (gatsby-*.js: the entries of the plugins, at the root of their packages)
  if (!/^(?:src|bin|native\/src)\/|^gatsby-[^/]+$/.test(rest)) return undefined
  return name === "goatly" ? "core" : "packages"
}

/** The lines that hold code: not the blank ones, nor those with only a comment. */
export function countCodeLines(text) {
  let count = 0
  let inComment = false
  for (const line of text.split("\n")) {
    let rest = line.trim()
    while (inComment || rest.startsWith("/*")) {
      const end = rest.indexOf("*/", inComment ? 0 : 2)
      inComment = end === -1
      if (inComment) break
      rest = rest.slice(end + 2).trim()
    }
    if (!inComment && rest && !rest.startsWith("//")) count++
  }
  return count
}

function measureLines(root) {
  const lines = { core: 0, packages: 0, tests: 0 }
  const files = execFileSync("git", ["ls-files", "-z", "packages", "scripts"], {
    cwd: root,
    encoding: "utf8",
  })
  for (const file of files.split("\0")) {
    const category = categoryOf(file)
    if (category) lines[category] += countCodeLines(fs.readFileSync(path.join(root, file), "utf8"))
  }
  return lines
}

// oxlint's complexity rule with a maximum of 0 reports every function. It is not in .oxlintrc.json,
// because a warning there fails the lint job.
function measureComplexity(root) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-metrics-"))
  try {
    const config = path.join(dir, "oxlintrc.json")
    const rules = { complexity: ["warn", { max: 0 }] }
    fs.writeFileSync(config, JSON.stringify({ categories: { correctness: "off" }, rules }))
    const oxlint = path.join(REPO, "node_modules", "oxlint", "bin", "oxlint")
    const output = execFileSync(
      process.execPath,
      [oxlint, "--config", config, "--format", "json", "packages"],
      { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    )
    let functions = 0
    const complex = []
    for (const { code, message, filename, labels } of JSON.parse(output).diagnostics) {
      const file = filename.replaceAll("\\", "/")
      const category = categoryOf(file)
      if (code !== "eslint(complexity)" || !category || category === "tests") continue
      const [, name, complexity] = /(?:`(.+)` )?has a complexity of (\d+)/.exec(message)
      functions++
      if (Number(complexity) > MAX_COMPLEXITY) {
        const line = labels[0].span.line
        complex.push({ file, line, name: name ?? "(anonymous)", complexity: Number(complexity) })
      }
    }
    if (functions === 0) throw new Error("oxlint reported no functions: did its output change?")
    complex.sort((a, b) => b.complexity - a.complexity)
    return { functions, complex }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// what the browser loads for the home page of examples/blog: React, goatly's runtime and the page
function measureBundle(root) {
  const site = path.join(root, "examples", "blog")
  for (const dir of [".cache", "public"]) {
    fs.rmSync(path.join(site, dir), { recursive: true, force: true })
  }
  // (stdout is for the report)
  const stdio = ["ignore", 2, 2]
  const goatly = path.join(root, "packages", "goatly", "bin", "goatly.js")
  execFileSync(process.execPath, [goatly, "build"], { cwd: site, stdio })
  const json = path.join(site, "public", "bundle-size.json")
  const script = path.join(REPO, "examples", "benchmark", "bundle-size.mjs")
  execFileSync(process.execPath, [script, "--json", json, path.join(site, "public"), "/"], {
    stdio,
  })
  const { files, raw, gzip } = JSON.parse(fs.readFileSync(json, "utf8")).pages["/"]
  if (files.length === 0) throw new Error("The home page of examples/blog loads no JavaScript")
  return { raw, gzip }
}

/**
 * The functions above the limit that are new or more complex than in `base`. They are matched by
 * file and name, and those that share both (anonymous ones) by their rank.
 */
export function moreComplex(base, head) {
  const before = new Map()
  const keyOf = ({ file, name }) => `${file}\0${name}`
  const descending = (list) => list.toSorted((a, b) => b.complexity - a.complexity)
  for (const entry of descending(base)) {
    before.set(keyOf(entry), [...(before.get(keyOf(entry)) ?? []), entry.complexity])
  }
  return descending(head).flatMap((entry) => {
    const was = before.get(keyOf(entry))?.shift()
    return was === undefined || entry.complexity > was ? [{ ...entry, was }] : []
  })
}

const number = (n) => n.toLocaleString("en-US")
const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`
const thousands = (lines) => `${(lines / 1000).toFixed(1)}k lines`
const signed = (n, format) => (n === 0 ? "–" : `${n > 0 ? "+" : "−"}${format(Math.abs(n))}`)

export function report(head, base) {
  const rows = [
    ["First-load JavaScript (gzip)", (m) => m.bundle.gzip, (n) => (n < 1024 ? `${n} B` : kb(n))],
    ["Core code, `goatly` (lines)", (m) => m.lines.core, number],
    ["Code of the `@goatly` packages (lines)", (m) => m.lines.packages, number],
    ["Test code (lines)", (m) => m.lines.tests, number],
    ["Functions", (m) => m.functions, number],
    [`Functions with a complexity above ${MAX_COMPLEXITY}`, (m) => m.complex.length, number],
  ]
  const lines = ["## Code metrics", ""]
  if (base) {
    lines.push("| | Base | Now | Change |", "| --- | ---: | ---: | ---: |")
    for (const [label, get, format] of rows) {
      const change = signed(get(head) - get(base), format)
      lines.push(`| ${label} | ${format(get(base))} | ${format(get(head))} | ${change} |`)
    }
  } else {
    lines.push("| | |", "| --- | ---: |")
    for (const [label, get, format] of rows) lines.push(`| ${label} | ${format(get(head))} |`)
  }

  const listed = base ? moreComplex(base.complex, head.complex) : head.complex.slice(0, 10)
  if (listed.length > 0) {
    const title = base ? "New or more complex functions above the limit" : "Most complex functions"
    lines.push("", `### ${title}`, "")
    for (const { file, line, name, complexity, was } of listed) {
      const before = was === undefined ? "" : ` (was ${was})`
      lines.push(`- ${complexity}${before}: \`${name}\`, ${file}:${line}`)
    }
  }
  return lines.join("\n")
}

/** What got worse since `base`, as warnings of GitHub Actions. */
export function warnings(head, base) {
  const result = []
  const growth = head.bundle.gzip - base.bundle.gzip
  if (growth > MAX_BUNDLE_GROWTH) {
    result.push(
      `::warning title=Bundle size::The first-load JavaScript of examples/blog grows by ${kb(growth)} (gzip), to ${kb(head.bundle.gzip)}`,
    )
  }
  for (const { file, line, name, complexity, was } of moreComplex(base.complex, head.complex)) {
    const before = was === undefined ? "" : `, up from ${was}`
    result.push(
      `::warning file=${file},line=${line},title=Complexity::${name} has a complexity of ${complexity}${before} (limit: ${MAX_COMPLEXITY}). Consider splitting it.`,
    )
  }
  return result.slice(0, MAX_WARNINGS)
}

/** The badges, by file name. */
export function badges({ bundle, lines, functions, complex }) {
  const badge = (label, message, color = "blue") => ({ schemaVersion: 1, label, message, color })
  const share = complex.length / functions
  const color = share < 0.02 ? "green" : share < 0.04 ? "yellow" : "orange"
  return {
    "bundle-size.json": badge("first-load JS with React", `${kb(bundle.gzip)} gzip`),
    "core-code.json": badge("core code", thousands(lines.core)),
    "test-code.json": badge("test code", thousands(lines.tests)),
    "complexity.json": badge(
      "complex functions",
      `${number(complex.length)} of ${number(functions)}`,
      color,
    ),
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: REPO },
      json: { type: "string" },
      base: { type: "string" },
      badges: { type: "string" },
    },
  })
  const root = path.resolve(values.root)
  const metrics = {
    bundle: measureBundle(root),
    lines: measureLines(root),
    ...measureComplexity(root),
  }
  if (values.json) fs.writeFileSync(values.json, JSON.stringify(metrics, null, 2))
  if (values.badges) {
    fs.mkdirSync(values.badges, { recursive: true })
    for (const [file, badge] of Object.entries(badges(metrics))) {
      fs.writeFileSync(path.join(values.badges, file), JSON.stringify(badge))
    }
  }
  const base = values.base && JSON.parse(fs.readFileSync(values.base, "utf8"))
  console.log(report(metrics, base))
  // (stderr: stdout is the summary of the job)
  if (base && process.env.GITHUB_ACTIONS) {
    for (const warning of warnings(metrics, base)) console.error(warning)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
