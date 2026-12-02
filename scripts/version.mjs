#!/usr/bin/env node
// Sets the next version of the packages in packages/*, for a release ("Releases" in
// CONTRIBUTING.md). Run by the Version workflow (.github/workflows/version.yml), which opens the
// pull request; it also runs on a maintainer's machine (it needs Node only, no install).
//
//   node scripts/version.mjs <bump> [--only <name>,...] [--preid <id>] [--dry-run]
//
// <bump> is patch, minor, major, prerelease or an exact version (1.2.0, 1.0.0-beta.1). Each package
// moves from its own version: patch 0.1.1 → 0.1.2, minor → 0.2.0, major → 1.0.0. A prerelease
// leaves for its release: patch 1.0.0-beta.2 → 1.0.0. prerelease 0.1.1 → 0.1.2-beta.0, and
// 0.1.2-beta.0 → 0.1.2-beta.1 (--preid names the identifier, beta by default; another one starts
// over at .0).
//
// Every public package moves, or those --only names. goatly depends on @goatly/wasm at its exact
// version, so naming one of them moves both. goatly's version is also written to GOATLY_VERSION
// (packages/goatly/src/node/bootstrap.ts) and GENERATOR (packages/goatly/src/node/build/index.ts).
//
// In GitHub Actions it writes to the step's outputs: `title` (the commit message and pull request
// title, chore(release): ...), `branch` (release/...) and `body` (a Markdown list of the changes).
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.join(import.meta.dirname, "..")
// packages that move together: goatly depends on @goatly/wasm at its exact version (workspace:*)
const lockstep = [["goatly", "@goatly/wasm"]]
// where goatly's version is in its source, besides its package.json
const goatlyVersionFiles = [
  {
    file: "packages/goatly/src/node/bootstrap.ts",
    pattern: /(const GOATLY_VERSION = ")([^"]+)(")/,
  },
  {
    file: "packages/goatly/src/node/build/index.ts",
    pattern: /(const GENERATOR = "goatly )([^"]+)(")/,
  },
]

// semver without build metadata (npm ignores it)
const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/

function parse(version) {
  const match = semverPattern.exec(version)
  if (!match) return null
  const [, major, minor, patch, pre] = match
  return { major: +major, minor: +minor, patch: +patch, pre: pre ? pre.split(".") : [] }
}

// < 0, 0 or > 0 as a is lower than, equal to or higher than b (semver precedence)
export function compare(a, b) {
  const [x, y] = [parse(a), parse(b)]
  for (const key of ["major", "minor", "patch"]) if (x[key] !== y[key]) return x[key] - y[key]
  // a version without a prerelease is higher than its prereleases
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]]
    if (p === undefined) return -1
    if (q === undefined) return 1
    if (p === q) continue
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)]
    if (pn && qn) return +p - +q
    // numeric identifiers are lower than alphanumeric ones
    if (pn !== qn) return pn ? -1 : 1
    return p < q ? -1 : 1
  }
  return 0
}

// the version after `version` for a bump (patch, minor, major, prerelease or an exact version)
export function next(version, bump, preid = "beta") {
  const to = nextUnchecked(version, bump, preid)
  // (a prerelease with another identifier can sort lower: 1.0.0-rc.1 → 1.0.0-beta.0)
  if (compare(to, version) <= 0) throw new Error(`${to} is not higher than ${version}`)
  return to
}

function nextUnchecked(version, bump, preid) {
  const v = parse(version)
  if (!v) throw new Error(`${version} is not a semver version`)
  const { major, minor, patch, pre } = v
  const isPre = pre.length > 0
  switch (bump) {
    case "patch":
      return isPre ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch + 1}`
    case "minor":
      return isPre && patch === 0 ? `${major}.${minor}.0` : `${major}.${minor + 1}.0`
    case "major":
      return isPre && minor === 0 && patch === 0 ? `${major}.0.0` : `${major + 1}.0.0`
    case "prerelease": {
      if (!/^[0-9a-zA-Z-]+$/.test(preid) || /^\d+$/.test(preid)) {
        throw new Error(`--preid ${preid}: expected an identifier such as beta or rc`)
      }
      const base = `${major}.${minor}.${patch}`
      const last = pre.at(-1)
      if (isPre && pre[0] === preid && pre.length === 2 && /^\d+$/.test(last)) {
        return `${base}-${preid}.${+last + 1}`
      }
      // a prerelease of the same version with another identifier, or of the next patch
      return isPre ? `${base}-${preid}.0` : `${major}.${minor}.${patch + 1}-${preid}.0`
    }
    default: {
      if (!parse(bump)) {
        throw new Error(`${bump}: expected patch, minor, major, prerelease or a version (1.2.0)`)
      }
      return bump
    }
  }
}

// the public packages in packages/*, each with its package.json
function packages() {
  const dir = path.join(root, "packages")
  return fs
    .readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const file = path.join(dir, name, "package.json")
      if (!fs.existsSync(file)) return []
      const text = fs.readFileSync(file, "utf8")
      const manifest = JSON.parse(text)
      return manifest.private
        ? []
        : [{ name: manifest.name, version: manifest.version, file, text }]
    })
}

function usage(message) {
  if (message) console.error(message)
  console.error(
    "usage: node scripts/version.mjs <patch|minor|major|prerelease|version> [--only <name>,...] [--preid <id>] [--dry-run]",
  )
  process.exit(1)
}

function main(argv) {
  const positional = []
  const options = { only: [], preid: "beta", dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--dry-run") options.dryRun = true
    else if (arg === "--only" || arg === "--preid") {
      const value = argv[++i]
      if (value === undefined) usage(`${arg} needs a value`)
      if (arg === "--preid") options.preid = value
      else options.only.push(...value.split(/[\s,]+/).filter(Boolean))
    } else if (arg.startsWith("--")) usage(`unknown option ${arg}`)
    else positional.push(arg)
  }
  if (positional.length !== 1) usage()
  const [bump] = positional

  const all = packages()
  const byName = new Map(all.map((p) => [p.name, p]))
  let selected = all
  if (options.only.length > 0) {
    const names = new Set(options.only)
    for (const name of names) {
      if (!byName.has(name)) {
        usage(
          `--only ${name}: not a public package in packages/* (${[...byName.keys()].join(", ")})`,
        )
      }
    }
    for (const group of lockstep) {
      if (group.some((name) => names.has(name))) for (const name of group) names.add(name)
    }
    selected = all.filter((p) => names.has(p.name))
  }

  let changes
  try {
    changes = selected.map((p) => ({
      ...p,
      from: p.version,
      to: next(p.version, bump, options.preid),
    }))
  } catch (error) {
    usage(error.message)
  }
  // the lockstep packages have to end up at one version (they are released together)
  for (const group of lockstep) {
    const versions = new Set(changes.filter((c) => group.includes(c.name)).map((c) => c.to))
    if (versions.size > 1) {
      usage(`${group.join(" and ")} move together, but would get ${[...versions].join(" and ")}`)
    }
  }

  const writes = []
  for (const change of changes) {
    // replaces only the version field, to keep the file's formatting
    const versionPattern = /("version"\s*:\s*")([^"]+)(")/
    if (versionPattern.exec(change.text)?.[2] !== change.from) {
      throw new Error(`${change.file}: its first "version" field isn't the package's version`)
    }
    const text = change.text.replace(versionPattern, `$1${change.to}$3`)
    writes.push({ file: change.file, text })
    console.log(`${change.name}: ${change.from} → ${change.to}`)
  }
  const goatly = changes.find((c) => c.name === "goatly")
  if (goatly) {
    for (const { file, pattern } of goatlyVersionFiles) {
      const full = path.join(root, file)
      const text = fs.readFileSync(full, "utf8")
      const match = pattern.exec(text)
      if (!match) throw new Error(`${file}: no ${pattern} to write goatly's version to`)
      if (match[2] !== goatly.from) {
        throw new Error(`${file} has goatly ${match[2]}, its package.json ${goatly.from}`)
      }
      writes.push({ file: full, text: text.replace(pattern, `$1${goatly.to}$3`) })
      console.log(`  ${file}`)
    }
  }
  if (!options.dryRun) for (const { file, text } of writes) fs.writeFileSync(file, text)

  // what else mentions goatly's old version (READMEs, docs): for a person to look at
  let leftovers = []
  if (goatly) {
    const { stdout } = spawnSync(
      "git",
      [
        "grep",
        "-l",
        "-w",
        "-F",
        goatly.from,
        "--",
        ".",
        ":!pnpm-lock.yaml",
        ":!**/package.json",
        ":!scripts/version.mjs",
      ],
      { cwd: root, encoding: "utf8" },
    )
    // (in a dry run, the files it would write still have it)
    const written = new Set(
      writes.map((w) => path.relative(root, w.file).split(path.sep).join("/")),
    )
    leftovers = (stdout ?? "").split("\n").filter((file) => file && !written.has(file))
    if (leftovers.length > 0) {
      console.log(`\nThese files still mention ${goatly.from}, check them by hand:`)
      for (const file of leftovers) console.log(`  ${file}`)
    }
  }

  const versions = new Set(changes.map((c) => c.to))
  const title =
    versions.size === 1 && changes.length === all.length
      ? `chore(release): ${changes[0].to}`
      : `chore(release): ${changes.map((c) => `${c.name} ${c.to}`).join(", ")}`
  const branch =
    versions.size === 1 && changes.length === all.length
      ? `release/${changes[0].to}`
      : `release/${changes.map((c) => `${c.name.replace(/^@goatly\//, "")}-${c.to}`).join("_")}`
  let body = changes.map((c) => `- \`${c.name}\`: ${c.from} → ${c.to}`).join("\n")
  if (leftovers.length > 0) {
    body +=
      `\n\nThese files still mention goatly ${goatly.from}; update the ones that should name ` +
      `the new version (install instructions), not the ones that record a past one (benchmarks):\n\n` +
      leftovers.map((file) => `- \`${file}\``).join("\n")
  }
  if (options.dryRun) console.log("\n(dry run: nothing written)")
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `title=${title}\nbranch=${branch}\nbody<<EOF_BODY\n${body}\nEOF_BODY\n`,
    )
  }
}

// (run, not imported)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
