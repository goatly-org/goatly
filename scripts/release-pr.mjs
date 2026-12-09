#!/usr/bin/env node
// Applies and checks the release patch, then writes the release pull request's title and
// description ("Releases" in CONTRIBUTING.md). The Version workflow (.github/workflows/version.yml)
// runs it in its pull-request job, which has write permissions, before that job pushes the release
// branch.
//
//   node scripts/release-pr.mjs <patch> --pr-body <file>
//
// The patch comes from the workflow's version job (scripts/version.mjs), where the code of the
// dependencies ran (changesets and its dependencies, oxfmt): the pull-request job takes nothing
// else from that job, and checks the patch before it pushes it. This script is loaded before it
// applies the patch (git apply --index), so the patch can't change what checks it. It fails unless
// each change is one that `changeset version` and scripts/version.mjs make:
//   - .changeset: deleting changesets (*.md, pre/*.md) and pre.json, moving a changeset into pre/
//   - the CHANGELOG.md of a public package (packages/*): adding lines, or the file
//   - the package.json of a public package: its "version", and nothing else
//   - goatly's GOATLY_VERSION and GENERATOR, and the install instructions in the Markdown files:
//     exactly what scripts/version.mjs writes for the new versions (scripts/release-lib.mjs)
// on regular files only (no binary file, symbolic link, submodule or executable bit), and it fails
// unless at least one version changes. The title and the description are made from the changes it
// applied. In GitHub Actions it writes `title` to the step's outputs.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import {
  changelogEntry,
  goatlyVersionFiles,
  hasInstallInstructions,
  isPrerelease,
  noChanges,
  publicPackages,
  root,
  semver,
  withGoatlyVersion,
  withInstallVersions,
} from "./release-lib.mjs"

function usage(message) {
  if (message) console.error(message)
  console.error("usage: node scripts/release-pr.mjs <patch> --pr-body <file>")
  process.exit(1)
}

const args = process.argv.slice(2)
let patch
let prBody
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--pr-body" && args[i + 1] !== undefined) prBody = args[++i]
  else if (!args[i].startsWith("--") && patch === undefined) patch = args[i]
  else usage(`unknown argument ${args[i]}`)
}
if (!patch || !prBody) usage()

// (no external diff drivers or text conversion: only git itself reads the changes)
function git(gitArgs) {
  const result = spawnSync("git", gitArgs, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`git ${gitArgs.join(" ")}: ${result.stderr.trim()}`)
  return result.stdout
}
// a file as it is in the commit the patch applies to (HEAD), and as it is after applying it
const before = (file) => git(["show", `HEAD:${file}`])
const after = (file) => fs.readFileSync(path.join(root, file), "utf8")

if (git(["status", "--porcelain"]).trim() !== "") usage("the working tree has changes")
const applied = spawnSync("git", ["apply", "--index", "--whitespace=nowarn", path.resolve(patch)], {
  cwd: root,
  stdio: "inherit",
})
if (applied.status !== 0) usage("the patch does not apply")

const problems = []
const fail = (file, message) => problems.push(`${file}: ${message}`)

// the changed files, as git reads them: [{ status, oldMode, newMode, file, to }]
const entries = []
{
  const fields = git(["diff", "--cached", "--raw", "-z", "-M", "--no-ext-diff", "--no-textconv"])
    .split("\0")
    .filter(Boolean)
  for (let i = 0; i < fields.length;) {
    const [oldMode, newMode, , , status] = fields[i++].slice(1).split(" ")
    const file = fields[i++]
    const to = /^[RC]/.test(status) ? fields[i++] : undefined
    entries.push({ status, oldMode, newMode, file, to })
  }
}
const binary = new Set()
for (const line of git(["diff", "--cached", "--numstat", "-z", "-M", "--no-ext-diff"]).split(
  "\0",
)) {
  const match = /^-\t-\t(.+)$/.exec(line)
  if (match) binary.add(match[1])
}

const packages = publicPackages()
const changelogs = new Map()
const manifests = new Map()
for (const [name, { dir }] of packages) {
  const relative = path.relative(root, dir).split(path.sep).join("/")
  changelogs.set(`${relative}/CHANGELOG.md`, name)
  manifests.set(`${relative}/package.json`, name)
}
const changeset = /^\.changeset\/[^/]+\.md$/
const preChangeset = /^\.changeset\/pre\/[^/]+\.md$/

// the versions before and after the patch
const changes = []
for (const [name, { version, dir }] of packages) {
  const file = `${path.relative(root, dir).split(path.sep).join("/")}/package.json`
  const from = JSON.parse(before(file)).version
  if (from !== version) changes.push({ name, dir, from, to: version })
}
for (const { name, to } of changes) {
  if (!new RegExp(`^${semver}$`).test(to)) fail(name, `${to} is not a version`)
}
if (changes.length === 0) problems.push("the patch changes no version")
const goatly = changes.find((c) => c.name === "goatly")

const markdownChecked = new Set()
for (const { status, oldMode, newMode, file, to } of entries) {
  if (![oldMode, newMode].every((mode) => mode === "100644" || mode === "000000")) {
    fail(file, `mode ${oldMode} → ${newMode}: only regular files`)
    continue
  }
  if (binary.has(file) || (to && binary.has(to))) {
    fail(file, "binary change")
    continue
  }
  if (status === "D") {
    const isChangeset = changeset.test(file) && file !== ".changeset/README.md"
    if (!isChangeset && !preChangeset.test(file) && file !== ".changeset/pre.json") {
      fail(file, "deleted: only changesets can be")
    }
  } else if (status.startsWith("R")) {
    const ok =
      status === "R100" &&
      changeset.test(file) &&
      file !== ".changeset/README.md" &&
      to === `.changeset/pre/${path.posix.basename(file)}`
    if (!ok) fail(file, `renamed to ${to}: only a changeset into .changeset/pre can be`)
  } else if (status === "A" || status === "M") {
    if (changelogs.has(file)) {
      const deleted = git(["diff", "--cached", "--numstat", "--no-ext-diff", "--", file])
      if (!/^\d+\t0\t/.test(deleted)) fail(file, "changelog lines removed: only additions")
    } else if (status === "A") {
      fail(file, "added: only a package's CHANGELOG.md can be")
    } else if (manifests.has(file)) {
      const next = JSON.parse(after(file)).version
      const expected = before(file).replace(/("version"\s*:\s*")[^"]*(")/, `$1${next}$2`)
      if (after(file) !== expected) fail(file, "changes more than its version")
    } else if (goatlyVersionFiles.some((entry) => entry.file === file)) {
      // (checked below, with or without a change)
    } else if (hasInstallInstructions(file)) {
      markdownChecked.add(file)
      if (after(file) !== withInstallVersions(before(file), changes)) {
        fail(file, "changes more than the install instructions' versions")
      }
    } else {
      fail(file, "changed: not a file a release changes")
    }
  } else {
    fail(file, `status ${status}`)
  }
}

// the version strings: as scripts/version.mjs writes them, whether the patch changes them or not
for (const entry of goatlyVersionFiles) {
  if (!fs.existsSync(path.join(root, entry.file))) {
    fail(entry.file, "deleted")
    continue
  }
  const expected = goatly
    ? withGoatlyVersion(entry, before(entry.file), goatly.from, goatly.to)
    : before(entry.file)
  if (after(entry.file) !== expected) fail(entry.file, "not goatly's new version, or more")
}
const markdown = git(["ls-files", "-z", "--", "*.md"]).split("\0").filter(hasInstallInstructions)
for (const file of markdown) {
  if (markdownChecked.has(file) || !fs.existsSync(path.join(root, file))) continue
  if (withInstallVersions(after(file), changes) !== after(file)) {
    fail(file, "the install instructions don't name the new versions")
  }
}

if (problems.length > 0) {
  console.error("The release patch has changes a release doesn't make:\n")
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
console.log("The patch only makes a release's changes:")
for (const { status, file, to } of entries)
  console.log(`  ${status} ${file}${to ? ` → ${to}` : ""}`)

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
      ":!**/CHANGELOG.md",
    ],
    { cwd: root, encoding: "utf8" },
  )
  leftovers = (stdout ?? "").split("\n").filter(Boolean)
}

const versions = [...new Set(changes.map((c) => c.to))]
const title =
  versions.length === 1
    ? `chore(release): ${versions[0]}`
    : `chore(release): ${changes.map((c) => `${c.name} ${c.to}`).join(", ")}`

const sections = []
const unchanged = []
for (const change of changes) {
  const entry = changelogEntry(change.dir, change.to)
  if (!entry || entry === noChanges) unchanged.push(change)
  else sections.push(`## ${change.name} ${change.to}\n\n${entry}`)
}
let body =
  "Merging this pull request releases the packages below: the Publish workflow stages them on " +
  'npm, and a maintainer approves them there with 2FA ("Releases" in CONTRIBUTING.md).' +
  (versions.some(isPrerelease)
    ? " These are prereleases: npm gets them with the dist-tag `next`."
    : "") +
  "\n\n" +
  changes.map((c) => `- \`${c.name}\`: ${c.from} → ${c.to}`).join("\n")
if (sections.length > 0) body += `\n\n${sections.join("\n\n")}`
if (unchanged.length > 0) {
  body += `\n\nNo changes of their own: ${unchanged.map((c) => `\`${c.name}\``).join(", ")}.`
}
if (leftovers.length > 0) {
  body +=
    `\n\n<details><summary>Other files that mention ${goatly.from}</summary>\n\n` +
    "Most record a past version (benchmarks). One that should name the new version: edit it on " +
    "this branch right before merging (each push to develop rewrites the branch), or teach " +
    "withInstallVersions (scripts/release-lib.mjs) its pattern.\n\n" +
    leftovers.map((file) => `- \`${file}\``).join("\n") +
    "\n\n</details>"
}
fs.mkdirSync(path.dirname(path.resolve(prBody)), { recursive: true })
fs.writeFileSync(prBody, `${body}\n`)
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `title=${title}\n`)
