#!/usr/bin/env node
// Versions the packages in packages/* from the pending changesets (.changeset/*.md), for a release
// ("Releases" in CONTRIBUTING.md). The Version workflow (.github/workflows/version.yml) runs it on
// every push to develop and puts the result into the release pull request.
//
//   node scripts/version.mjs [--pr-body <file>]
//
// It runs `changeset version`, which sets the new version in each package's package.json, writes
// their CHANGELOG.md and deletes the changesets it used. Then it writes goatly's version to
// GOATLY_VERSION (packages/goatly/src/node/bootstrap.ts) and GENERATOR
// (packages/goatly/src/node/build/index.ts), and, for a version that is not a prerelease, to the
// install instructions in the READMEs ("gatsby": "npm:goatly@^1.2.3", "@goatly/redact": "^1.2.3",
// "goatly's version (1.2.3)").
//
// It needs `pnpm install` (the root's devDependencies are enough) and, for the changelog's links
// to pull requests and authors (@changesets/changelog-github), a GitHub token in GITHUB_TOKEN:
// `GITHUB_TOKEN=$(gh auth token) node scripts/version.mjs` on a maintainer's machine.
//
// --pr-body writes the release pull request's description (the new changelog entries) to <file>.
// In GitHub Actions it writes to the step's outputs: `changed` (true when a version changed),
// `title` (the commit message and pull request title, chore(release): ...) and `version`.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { changelogEntry, noChanges, publicPackages, root } from "./changelog.mjs"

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

const isPrerelease = (version) => version.includes("-")

// replaces each match of `pattern` in the tracked Markdown files (not the changelogs); returns the
// files it changed
function replaceInMarkdown(pattern, replacement) {
  const { stdout, status } = spawnSync("git", ["ls-files", "-z", "--", "*.md"], {
    cwd: root,
    encoding: "utf8",
  })
  if (status !== 0) throw new Error("git ls-files failed")
  const changed = []
  for (const file of stdout.split("\0")) {
    if (!file || path.basename(file) === "CHANGELOG.md") continue
    const full = path.join(root, file)
    // (the changesets that changeset version deleted)
    if (!fs.existsSync(full)) continue
    const text = fs.readFileSync(full, "utf8")
    const next = text.replace(pattern, replacement)
    if (next !== text) {
      fs.writeFileSync(full, next)
      changed.push(file)
    }
  }
  return changed
}

// changesets in .changeset, or in .changeset/pre (pre mode, and after `changeset pre exit` until
// the release)
function hasChangesets() {
  const dir = path.join(root, ".changeset")
  const markdown = (sub) =>
    fs.existsSync(path.join(dir, sub))
      ? fs.readdirSync(path.join(dir, sub)).filter((f) => f.endsWith(".md") && f !== "README.md")
      : []
  return markdown(".").length > 0 || markdown("pre").length > 0
}

function usage(message) {
  if (message) console.error(message)
  console.error("usage: node scripts/version.mjs [--pr-body <file>]")
  process.exit(1)
}

function main(argv) {
  let prBody
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--pr-body" && argv[i + 1] !== undefined) prBody = argv[++i]
    else usage(`unknown argument ${argv[i]}`)
  }

  const output = (values) => {
    if (!process.env.GITHUB_OUTPUT) return
    const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`)
  }
  // (changeset version fails without changesets)
  if (!hasChangesets()) {
    console.log("No changesets: nothing to release")
    output({ changed: false })
    return
  }

  const before = publicPackages()
  // (the CLI with this Node, rather than through pnpm: pnpm is a .cmd file on Windows)
  const cli = path.join(root, "node_modules/@changesets/cli/bin.js")
  if (!fs.existsSync(cli)) usage("@changesets/cli is not installed: run pnpm install")
  const result = spawnSync(process.execPath, [cli, "version"], {
    cwd: root,
    stdio: "inherit",
    // changesets formats the changelogs with `pnpm exec oxfmt`; after the version changes in the
    // package.json files, pnpm would first install the whole workspace (the Version workflow
    // installs only the root's devDependencies)
    env: { ...process.env, pnpm_config_verify_deps_before_run: "false" },
  })
  if (result.status !== 0) process.exit(result.status ?? 1)

  const after = publicPackages()
  const changes = [...after]
    .filter(([name, { version }]) => before.get(name)?.version !== version)
    .map(([name, { version, dir }]) => ({
      name,
      dir,
      from: before.get(name)?.version,
      to: version,
    }))
  // (in pre mode, the changesets of earlier prereleases stay in .changeset/pre)
  if (changes.length === 0) {
    console.log("\nNo version changed: nothing to release")
    output({ changed: false })
    return
  }
  console.log()
  for (const change of changes) console.log(`${change.name}: ${change.from} → ${change.to}`)

  const goatly = changes.find((c) => c.name === "goatly")
  const written = []
  if (goatly) {
    for (const { file, pattern } of goatlyVersionFiles) {
      const full = path.join(root, file)
      const text = fs.readFileSync(full, "utf8")
      const match = pattern.exec(text)
      if (!match) throw new Error(`${file}: no ${pattern} to write goatly's version to`)
      if (match[2] !== goatly.from) {
        throw new Error(`${file} has goatly ${match[2]}, its package.json had ${goatly.from}`)
      }
      fs.writeFileSync(full, text.replace(pattern, `$1${goatly.to}$3`))
      written.push(file)
    }
  }

  // the install instructions name the latest release, not a prerelease
  if (goatly && !isPrerelease(goatly.to)) {
    const v = String.raw`\d+\.\d+\.\d+`
    written.push(
      ...replaceInMarkdown(new RegExp(String.raw`(npm:goatly@\^)${v}\b`, "g"), `$1${goatly.to}`),
      ...replaceInMarkdown(
        new RegExp(String.raw`(goatly's version \()${v}(\))`, "g"),
        `$1${goatly.to}$2`,
      ),
    )
  }
  for (const change of changes) {
    if (!change.name.startsWith("@goatly/") || isPrerelease(change.to)) continue
    const name = change.name.replace("/", "\\/")
    const pattern = new RegExp(String.raw`("${name}": "\^)\d+\.\d+\.\d+(")`, "g")
    written.push(...replaceInMarkdown(pattern, `$1${change.to}$2`))
  }
  for (const file of new Set(written)) console.log(`  ${file}`)

  // what else mentions goatly's old version (READMEs, docs): for a person to look at
  let leftovers = []
  if (goatly?.from) {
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
        ":!**/CHANGELOG.md",
      ],
      { cwd: root, encoding: "utf8" },
    )
    leftovers = (stdout ?? "").split("\n").filter(Boolean)
    if (leftovers.length > 0) {
      console.log(`\nThese files still mention ${goatly.from}, check them by hand:`)
      for (const file of leftovers) console.log(`  ${file}`)
    }
  }

  const versions = [...new Set(changes.map((c) => c.to))]
  const title =
    versions.length === 1
      ? `chore(release): ${versions[0]}`
      : `chore(release): ${changes.map((c) => `${c.name} ${c.to}`).join(", ")}`
  output({ changed: true, title, version: goatly?.to ?? versions[0] })

  if (prBody) {
    const sections = []
    const unchanged = []
    for (const change of changes) {
      const entry = changelogEntry(change.dir, change.to)
      if (!entry || entry === noChanges) unchanged.push(change)
      else sections.push(`## ${change.name} ${change.to}\n\n${entry}`)
    }
    const prerelease = versions.some(isPrerelease)
    let body =
      "Merging this pull request releases the packages below: the Publish workflow stages them " +
      'on npm, and a maintainer approves them there with 2FA ("Releases" in CONTRIBUTING.md).' +
      (prerelease ? " These are prereleases: npm gets them with the dist-tag `next`." : "") +
      "\n\n" +
      changes.map((c) => `- \`${c.name}\`: ${c.from} → ${c.to}`).join("\n")
    if (sections.length > 0) body += `\n\n${sections.join("\n\n")}`
    if (unchanged.length > 0) {
      body += `\n\nNo changes of their own: ${unchanged.map((c) => `\`${c.name}\``).join(", ")}.`
    }
    if (leftovers.length > 0) {
      body +=
        `\n\n<details><summary>Other files that mention ${goatly.from}</summary>\n\n` +
        "Most record a past version (benchmarks). One that should name the new version: edit it " +
        "on this branch right before merging (each push to develop rewrites the branch), or " +
        "teach scripts/version.mjs its pattern.\n\n" +
        leftovers.map((file) => `- \`${file}\``).join("\n") +
        "\n\n</details>"
    }
    fs.mkdirSync(path.dirname(path.resolve(prBody)), { recursive: true })
    fs.writeFileSync(prBody, `${body}\n`)
  }
}

main(process.argv.slice(2))
