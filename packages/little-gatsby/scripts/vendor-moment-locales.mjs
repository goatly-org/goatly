#!/usr/bin/env node
// Regenerates src/node/schema/date-locales/ from moment's locale sources.
//
// The `@dateformat` extension formats dates exactly like Gatsby, which uses moment. Rather than
// depending on moment, little-gatsby ships moment's locale configurations (MIT) and its own small
// formatter. This script copies each locale's configuration, dropping what the formatter never
// reads (parsing regexes, calendar strings) and the helpers only they used.
//
// moment is in maintenance mode, so this rarely needs to run. Usage:
//
//   npm install --prefix /tmp/moment-src moment@2.31.0 acorn@8
//   node scripts/vendor-moment-locales.mjs /tmp/moment-src/node_modules
//   pnpm vitest run packages/little-gatsby/test/date.test.ts

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const modulesDir = process.argv[2]
if (!modulesDir) {
  console.error("usage: vendor-moment-locales.mjs <node_modules dir containing moment and acorn>")
  process.exit(1)
}
const require = createRequire(path.resolve(modulesDir, "noop.js"))
const acorn = require("acorn")
const momentDir = path.dirname(require.resolve("moment/package.json"))
const momentVersion = JSON.parse(
  fs.readFileSync(path.join(momentDir, "package.json"), "utf8"),
).version
const srcDir = path.join(momentDir, "src", "locale")
const outDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/node/schema/date-locales",
)

// Config keys only used to parse dates or render calendar() strings.
const DROPPED_KEYS = new Set([
  "calendar",
  "calendarEl",
  "dayOfMonthOrdinalParse",
  "eraYearOrdinalParse",
  "eraYearOrdinalRegex",
  "fullWeekdaysParse",
  "isPM",
  "longMonthsParse",
  "meridiemHour",
  "meridiemParse",
  "minWeekdaysParse",
  "monthsParse",
  "monthsParseExact",
  "monthsRegex",
  "monthsShortRegex",
  "monthsShortStrictRegex",
  "monthsStrictRegex",
  "preparse",
  "shortMonthsParse",
  "shortWeekdaysParse",
  "weekdaysParse",
  "weekdaysParseExact",
])

/** Identifiers a node reads (over-approximated: keeping an unused helper is harmless). */
function referencedNames(node, names = new Set()) {
  if (!node || typeof node !== "object") return names
  if (Array.isArray(node)) {
    for (const child of node) referencedNames(child, names)
    return names
  }
  if (node.type === "Identifier") names.add(node.name)
  for (const [key, child] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue
    if (node.type === "MemberExpression" && key === "property" && !node.computed) continue
    if (node.type === "Property" && key === "key" && !node.computed) continue
    referencedNames(child, names)
  }
  return names
}

function vendorLocale(file) {
  const source = fs.readFileSync(path.join(srcDir, file), "utf8")
  const ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module" })
  const header = source.split("\n").filter((line) => line.startsWith("//!"))

  const exported = ast.body.find((n) => n.type === "ExportDefaultDeclaration")
  const call = exported?.declaration
  const config = call?.arguments?.[1]
  if (call?.callee?.property?.name !== "defineLocale" || config?.type !== "ObjectExpression")
    throw new Error(`${file}: expected export default moment.defineLocale(name, { ... })`)
  const properties = config.properties.filter((p) => !DROPPED_KEYS.has(p.key.name ?? p.key.value))
  if (properties.some((p) => p.key.name === "parentLocale"))
    throw new Error(`${file}: parentLocale is not supported by date-locale.ts`)

  // top-level helpers (functions and var declarators), kept when the config still reaches them
  const helpers = []
  for (const node of ast.body) {
    if (node.type === "FunctionDeclaration")
      helpers.push({ name: node.id.name, node, text: source.slice(node.start, node.end) })
    else if (node.type === "VariableDeclaration")
      for (const d of node.declarations)
        helpers.push({
          name: d.id.name,
          node: d,
          text: `${node.kind} ${source.slice(d.start, d.end)};`,
        })
    else if (node.type === "ExpressionStatement")
      // e.g. `monthsParse[7] = /^agustus/i`: belongs to the helpers it touches
      helpers.push({ statement: true, node, text: source.slice(node.start, node.end) })
    else if (node.type !== "ImportDeclaration" && node !== exported)
      throw new Error(`${file}: unexpected top-level ${node.type}`)
  }
  const needed = referencedNames(properties)
  for (let changed = true; changed;) {
    changed = false
    for (const h of helpers)
      if (needed.has(h.name) && !h.kept) {
        h.kept = changed = true
        referencedNames(h.node, needed)
      }
  }
  if (needed.has("moment")) throw new Error(`${file}: the kept config still uses moment`)
  const declared = new Set(helpers.filter((h) => !h.statement).map((h) => h.name))
  for (const h of helpers.filter((h) => h.statement)) {
    const touched = [...referencedNames(h.node)].filter((n) => declared.has(n))
    h.kept = touched.some((n) => needed.has(n))
    if (h.kept !== touched.every((n) => needed.has(n)))
      throw new Error(`${file}: a top-level statement mixes kept and dropped helpers`)
  }

  return [
    "// @ts-nocheck",
    `// Generated by scripts/vendor-moment-locales.mjs from moment ${momentVersion} src/locale/${file}`,
    "// (MIT, see ./LICENSE). Do not edit.",
    ...header,
    "",
    ...helpers.filter((h) => h.kept).map((h) => h.text + "\n"),
    "export default {",
    ...properties.map((p) => `    ${source.slice(p.start, p.end)},`),
    "};",
    "",
  ].join("\n")
}

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })
const names = []
for (const file of fs.readdirSync(srcDir).sort()) {
  if (!file.endsWith(".js")) continue
  const name = file.slice(0, -3)
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) throw new Error(`unexpected locale name ${name}`)
  names.push(name)
  fs.writeFileSync(path.join(outDir, `${name}.ts`), vendorLocale(file))
}
fs.copyFileSync(path.join(momentDir, "LICENSE"), path.join(outDir, "LICENSE"))
fs.writeFileSync(
  path.join(outDir, "index.ts"),
  [
    `// Generated by scripts/vendor-moment-locales.mjs from moment ${momentVersion}. Do not edit.`,
    "// Each locale is its own module so that only the locales a site queries are loaded.",
    "",
    "export const localeLoaders: Record<string, () => Promise<{ default: Record<string, unknown> }>> = {",
    ...names.map((n) => `  ${JSON.stringify(n)}: () => import("./${n}"),`),
    "}",
    "",
  ].join("\n"),
)
console.log(`vendored ${names.length} locales from moment ${momentVersion} into ${outDir}`)
