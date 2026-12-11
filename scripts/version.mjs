#!/usr/bin/env node
// Versions the packages in packages/* from the pending changesets (.changeset/*.md), for a release
// ("Releases" in CONTRIBUTING.md). The Version workflow (.github/workflows/version.yml) runs it
// on develop: weekly, by hand, and on pushes while the release pull request is open;
// scripts/release-pr.mjs then checks the result and makes the release pull request from it.
//
//   node scripts/version.mjs
//
// It runs `changeset version`, which sets the new version in each package's package.json, writes
// their CHANGELOG.md and deletes the changesets it used. Then it writes goatly's version to
// GOATLY_VERSION (packages/goatly/src/node/bootstrap.ts) and GENERATOR
// (packages/goatly/src/node/build/index.ts), and, for a version that is not a prerelease, to the
// install instructions in the Markdown files (withInstallVersions in scripts/release-lib.mjs).
//
// It needs `pnpm install` (the root's devDependencies are enough) and, for the changelog's links
// to pull requests and authors (@changesets/changelog-github), a GitHub token in GITHUB_TOKEN:
// `GITHUB_TOKEN=$(gh auth token) node scripts/version.mjs` on a maintainer's machine. In GitHub
// Actions it writes `changed` (true when a version changed) to the step's outputs.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import {
  goatlyVersionFiles,
  hasInstallInstructions,
  publicPackages,
  root,
  withGoatlyVersion,
  withInstallVersions,
} from "./release-lib.mjs"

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

// the tracked files with install instructions
function markdownFiles() {
  const { stdout, status } = spawnSync("git", ["ls-files", "-z", "--", "*.md"], {
    cwd: root,
    encoding: "utf8",
  })
  if (status !== 0) throw new Error("git ls-files failed")
  return stdout.split("\0").filter(hasInstallInstructions)
}

function output(values) {
  if (!process.env.GITHUB_OUTPUT) return
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`)
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`)
}

if (process.argv.length > 2) {
  console.error("usage: node scripts/version.mjs")
  process.exit(1)
}

// (changeset version fails without changesets)
if (!hasChangesets()) {
  console.log("No changesets: nothing to release")
  output({ changed: false })
  process.exit(0)
}

const before = publicPackages()
// (the CLI with this Node, rather than through pnpm: pnpm is a .cmd file on Windows)
const cli = path.join(root, "node_modules/@changesets/cli/bin.js")
if (!fs.existsSync(cli)) {
  console.error("@changesets/cli is not installed: run pnpm install")
  process.exit(1)
}
const result = spawnSync(process.execPath, [cli, "version"], {
  cwd: root,
  stdio: "inherit",
  // changesets formats the changelogs with `pnpm exec oxfmt`; after the version changes in the
  // package.json files, pnpm would first install the whole workspace (the Version workflow
  // installs only the root's devDependencies)
  env: { ...process.env, pnpm_config_verify_deps_before_run: "false" },
})
if (result.status !== 0) process.exit(result.status ?? 1)

const changes = [...publicPackages()]
  .filter(([name, { version }]) => before.get(name)?.version !== version)
  .map(([name, { version }]) => ({ name, from: before.get(name)?.version, to: version }))
// (in pre mode, the changesets of earlier prereleases stay in .changeset/pre)
if (changes.length === 0) {
  console.log("\nNo version changed: nothing to release")
  output({ changed: false })
  process.exit(0)
}
console.log()
for (const change of changes) console.log(`${change.name}: ${change.from} → ${change.to}`)

const goatly = changes.find((c) => c.name === "goatly")
const rewrite = (file, edit) => {
  const full = path.join(root, file)
  const text = fs.readFileSync(full, "utf8")
  const next = edit(text)
  if (next === text) return
  fs.writeFileSync(full, next)
  console.log(`  ${file}`)
}
if (goatly) {
  for (const entry of goatlyVersionFiles) {
    rewrite(entry.file, (text) => withGoatlyVersion(entry, text, goatly.from, goatly.to))
  }
}
for (const file of markdownFiles()) {
  // (a file deleted in the working tree)
  if (fs.existsSync(path.join(root, file))) {
    rewrite(file, (text) => withInstallVersions(text, changes))
  }
}
output({ changed: true })
