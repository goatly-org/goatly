#!/usr/bin/env node
// Publishes the packages in packages/* to npm with trusted publishing (OIDC, no npm token) from
// .github/workflows/publish.yml, and sets up new packages for it ("Publishing" in CONTRIBUTING.md).
//
//   node scripts/npm-publish.mjs plan                        Publish workflow, before installing
//   node scripts/npm-publish.mjs pack <dir>                  Publish workflow, after `pnpm build`
//   node scripts/npm-publish.mjs publish <dir> [--dry-run]   Publish workflow
//   node scripts/npm-publish.mjs bootstrap [--dry-run]       a new package, on a maintainer's machine
//
// `plan` lists the packages whose version (package.json) isn't on npm yet, without building
// anything (not a new package still at 0.0.0, which has had no release): in GitHub Actions it
// writes them to the step's outputs as `pending` (name@version ..., empty when every version is on
// npm). `pack` packs each of them into <dir>, with
// <dir>/release.json listing them in dependency order. `publish` checks release.json against the
// packages' package.json files and runs npm stage publish of those tarballs (npm 11.15.0 or
// later), in a job that installs, builds and runs nothing else: nothing but npm runs where the
// OIDC token can be requested. A maintainer then
// approves the staged versions with 2FA, which publishes them. In GitHub Actions, `publish` writes
// `released` (name@version ... staged or on npm) to the step's outputs, also after a failure.
//
// npm only adds a trusted publisher to a package that already exists, so a new package's first
// version can't come from the workflow. `bootstrap` publishes 0.0.0-bootstrap (dist-tag
// "bootstrap") of each package that isn't on npm yet with your npm login, then makes the package
// trust publish.yml for npm stage publish (`npm trust github`: npm 11.15.0 or later, 2FA enabled on
// the npm account). The Publish workflow has to stage through it within 2 days, or npm expires it.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

const root = path.join(import.meta.dirname, "..")
const registry = "https://registry.npmjs.org"
const repository = "goatly-org/goatly"
const workflow = "publish.yml"
const bootstrapVersion = "0.0.0-bootstrap"
const bootstrapTag = "bootstrap"
// prereleases (1.0.0-beta.1) go to this dist-tag, not latest
const prereleaseTag = "next"

const [command, ...args] = process.argv.slice(2)
const dryRun = args.includes("--dry-run")
const dirArg = args.find((arg) => !arg.startsWith("--"))

// npm and pnpm are .cmd files on Windows, which only run through a shell (no argument here has
// spaces)
function run(bin, cmdArgs, options = {}) {
  return process.platform === "win32"
    ? spawnSync([bin, ...cmdArgs].join(" "), { shell: true, stdio: "inherit", ...options })
    : spawnSync(bin, cmdArgs, { stdio: "inherit", ...options })
}
const npm = (cmdArgs, options) => run("npm", cmdArgs, options).status === 0

function requireNpm(min, feature) {
  const { stdout } = run("npm", ["--version"], { stdio: "pipe", encoding: "utf8" })
  const current = stdout?.trim() ?? ""
  const parse = (v) => v.split("-")[0].split(".").map(Number)
  const [a, b] = [parse(current), parse(min)]
  const index = a.findIndex((n, i) => n !== b[i])
  if (!current || (index !== -1 && !(a[index] > b[index]))) {
    console.error(`${feature} needs npm ${min} or later (this is npm ${current || "?"})`)
    process.exit(1)
  }
}

// the public packages in packages/*, each with its directory
function packages() {
  const dir = path.join(root, "packages")
  return fs
    .readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const file = path.join(dir, name, "package.json")
      if (!fs.existsSync(file)) return []
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
      return manifest.private ? [] : [{ ...manifest, dir: path.dirname(file) }]
    })
}

// the packages in an order where each comes after the workspace packages it depends on
function inDependencyOrder(manifests) {
  const byName = new Map(manifests.map((m) => [m.name, m]))
  const sorted = []
  const visiting = new Set()
  const visit = (m) => {
    if (sorted.includes(m)) return
    if (visiting.has(m)) throw new Error(`dependency cycle through ${m.name}`)
    visiting.add(m)
    const deps = { ...m.dependencies, ...m.optionalDependencies, ...m.peerDependencies }
    for (const dep of Object.keys(deps)) if (byName.has(dep)) visit(byName.get(dep))
    visiting.delete(m)
    sorted.push(m)
  }
  for (const m of manifests) visit(m)
  return sorted
}

// the versions of `name` on npm, or null when it isn't on npm
async function publishedVersions(name) {
  const response = await fetch(`${registry}/${name.replaceAll("/", "%2f")}`, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`${name}: ${response.url} answered ${response.status}`)
  return Object.keys((await response.json()).versions ?? {})
}

// what trusted publishing of a package needs in its package.json
function checkManifest(manifest) {
  // npm checks repository.url against the repository in the provenance (public repositories)
  if (!manifest.repository?.url?.includes(`github.com/${repository}`)) {
    throw new Error(`${manifest.name}: repository.url in its package.json must be ${repository}`)
  }
  // scoped packages are private unless published with access public
  if (manifest.name.startsWith("@") && manifest.publishConfig?.access !== "public") {
    throw new Error(
      `${manifest.name}: its package.json needs "publishConfig": { "access": "public" }`,
    )
  }
}

const isPrerelease = (version) => version.includes("-")

// the version of a package that has had no release: a new package keeps it until the release pull
// request gives it the version of the others (CONTRIBUTING.md, "Setting up a new package"), so
// merging the pull request that makes it public stages nothing
const unreleasedVersion = "0.0.0"
const unreleased = ({ name, version }) => {
  if (version !== unreleasedVersion) return false
  console.log(
    `${name}@${version}: no release yet (it gets its version from a release pull request)`,
  )
  return true
}

// fails when a package isn't on npm at all: npm only adds a trusted publisher to a package that
// exists
function exitIfMissing(missing) {
  if (missing.length === 0) return
  console.error(
    `\nNot on npm yet: ${missing.join(", ")}. npm only adds a trusted publisher to a package ` +
      "that exists: run `node scripts/npm-publish.mjs bootstrap` (CONTRIBUTING.md, Publishing).",
  )
  process.exit(1)
}

async function plan() {
  const pending = []
  const missing = []
  for (const manifest of inDependencyOrder(packages())) {
    const { name, version } = manifest
    checkManifest(manifest)
    if (unreleased(manifest)) continue
    const versions = await publishedVersions(name)
    if (!versions) missing.push(name)
    else if (versions.includes(version)) console.log(`${name}@${version}: already on npm`)
    else {
      console.log(`${name}@${version}: to publish`)
      pending.push(`${name}@${version}`)
    }
  }
  exitIfMissing(missing)
  if (pending.length === 0) console.log("\nNothing to publish: every package's version is on npm")
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `pending=${pending.join(" ")}\n`)
  }
}

async function pack() {
  if (!dirArg) usage()
  const out = path.resolve(dirArg)
  fs.mkdirSync(out, { recursive: true })
  const release = []
  const missing = []
  for (const manifest of inDependencyOrder(packages())) {
    const { name, version } = manifest
    checkManifest(manifest)
    if (unreleased(manifest)) continue
    const versions = await publishedVersions(name)
    if (!versions) {
      missing.push(name)
      continue
    }
    if (versions.includes(version)) {
      console.log(`${name}@${version}: already on npm`)
      continue
    }
    console.log(`\n${name}@${version}: packing`)
    // pnpm pack: runs prepack, turns workspace: versions into the packages' versions
    const before = new Set(fs.readdirSync(out))
    if (run("pnpm", ["pack", "--pack-destination", out], { cwd: manifest.dir }).status !== 0) {
      process.exit(1)
    }
    const tarballs = fs.readdirSync(out).filter((f) => f.endsWith(".tgz") && !before.has(f))
    if (tarballs.length !== 1) throw new Error(`${name}: expected one new tarball in ${out}`)
    release.push({
      name,
      version,
      tarball: tarballs[0],
      tag: isPrerelease(version) ? prereleaseTag : "latest",
    })
  }
  exitIfMissing(missing)
  fs.writeFileSync(path.join(out, "release.json"), `${JSON.stringify(release, null, 2)}\n`)
  console.log(
    release.length > 0
      ? `\nTo publish: ${release.map((p) => `${p.name}@${p.version}`).join(", ")}`
      : "\nNothing to publish: every package's version is on npm",
  )
}

// npm stage publish of the release's tarballs: npm keeps each version out of public access until a
// maintainer approves it with 2FA. Staging isn't public, so a failure doesn't stop the others.
// release.json comes from the pack job, where the dependencies' code ran (pnpm install, the
// build): each entry must be a public package at the version of its package.json, with the
// dist-tag and the tarball name that pack gives it
function checkRelease(release) {
  if (!Array.isArray(release)) throw new Error("release.json: not a list")
  const byName = new Map(packages().map((manifest) => [manifest.name, manifest]))
  for (const entry of release) {
    const { name, version, tarball, tag } = entry ?? {}
    const manifest = byName.get(name)
    const expectedTarball = `${String(name).replace(/^@/, "").replace("/", "-")}-${version}.tgz`
    const problems = [
      !manifest && "not a public package in packages/*",
      manifest && manifest.version !== version && `its package.json has ${manifest.version}`,
      version === unreleasedVersion && "not released yet",
      tag !== (isPrerelease(String(version)) ? prereleaseTag : "latest") && `dist-tag ${tag}`,
      tarball !== expectedTarball && `tarball ${tarball}, not ${expectedTarball}`,
    ].filter(Boolean)
    if (problems.length > 0) {
      throw new Error(`release.json, ${name}@${version}: ${problems.join("; ")}`)
    }
  }
}

async function publish() {
  if (!dirArg) usage()
  const dir = path.resolve(dirArg)
  const release = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"))
  checkRelease(release)
  requireNpm("11.15.0", "Staged publishing")
  const staged = []
  // what is on npm already (approved after an earlier attempt of the job)
  const onNpm = []
  const failed = []
  for (const { name, version, tarball, tag } of release) {
    const id = `${name}@${version}`
    if ((await publishedVersions(name))?.includes(version)) {
      console.log(`${id}: already on npm`)
      onNpm.push(id)
      continue
    }
    console.log(`\n${id}: staging (dist-tag ${tag})`)
    // latest is npm's default tag: given explicitly, npm would also move it back to a lower version
    const tagArgs = tag === "latest" ? [] : ["--tag", tag]
    const stageArgs = ["stage", "publish", path.join(dir, tarball), "--ignore-scripts", ...tagArgs]
    if (npm([...stageArgs, ...(dryRun ? ["--dry-run"] : [])])) staged.push(id)
    else failed.push(id)
  }

  const list = (ids) => ids.map((id) => `- \`${id}\``).join("\n")
  const summary = [
    staged.length > 0 &&
      `### ${dryRun ? "Would stage (dry run)" : "Staged"}\n\n${list(staged)}\n\n` +
        (dryRun
          ? ""
          : "Approve them on npmjs.com (Staged Packages, in your account) or with " +
            "`npm stage list` and `npm stage approve <id>`. Until then they aren't public.\n"),
    onNpm.length > 0 && `### Already on npm\n\n${list(onNpm)}\n`,
    failed.length > 0 &&
      `### Failed\n\n${list(failed)}\n\n` +
        `Check that each trusts ${repository}, workflow ${workflow}, with npm stage publish ` +
        "allowed (npmjs.com, the package's Settings, Trusted publishing). When npm answers that " +
        "the version is staged already, an earlier attempt staged it: approve or reject it.\n",
    release.length === 0 && "Nothing to publish: every package's version is on npm\n",
  ].filter(Boolean)
  console.log(`\n${summary.join("\n")}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n")}\n`)
  }
  // for the tag job, also after a failure: what of this release is staged or on npm
  if (process.env.GITHUB_OUTPUT && !dryRun) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `released=${[...staged, ...onNpm].join(" ")}\n`)
  }
  if (failed.length > 0) process.exit(1)
}

// npm publish of an empty placeholder package (package.json, README.md and LICENSE) from a
// temporary directory
function publishPlaceholder(manifest, placeholderVersion, publishArgs) {
  checkManifest(manifest)
  // npm never takes a version twice: the placeholder can't have the version of the first release
  if (manifest.version === placeholderVersion) {
    throw new Error(
      `${manifest.name}: its package.json is at ${placeholderVersion}, the placeholder's version`,
    )
  }
  const access = manifest.publishConfig?.access
  const pkg = {
    name: manifest.name,
    version: placeholderVersion,
    description: `Placeholder: ${manifest.name} (goatly) has no release yet`,
    license: manifest.license,
    repository: manifest.repository,
    ...(access && { publishConfig: { access } }),
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-publish-"))
  try {
    fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`)
    fs.writeFileSync(
      path.join(dir, "README.md"),
      `# ${manifest.name}\n\nThis version is an empty placeholder: it has no code. ${manifest.name} is part of goatly and has no release yet.\n`,
    )
    fs.copyFileSync(path.join(root, "LICENSE"), path.join(dir, "LICENSE"))
    return npm(["publish", ...publishArgs, ...(dryRun ? ["--dry-run"] : [])], { cwd: dir })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const trustArgs = (name) => [
  "trust",
  "github",
  name,
  "--file",
  workflow,
  "--repo",
  repository,
  // stage only: every version waits for a maintainer's approval (2FA)
  "--allow-stage-publish",
  "--yes",
]

async function bootstrap() {
  requireNpm("11.15.0", "npm trust")
  const untrusted = []
  let bootstrapped = 0
  for (const manifest of packages()) {
    const { name } = manifest
    if (await publishedVersions(name)) {
      console.log(`${name}: already on npm, skipped`)
      continue
    }
    bootstrapped++
    console.log(`\n${name}: publishing ${name}@${bootstrapVersion} (dist-tag ${bootstrapTag})`)
    if (!publishPlaceholder(manifest, bootstrapVersion, ["--tag", bootstrapTag])) process.exit(1)
    if (dryRun) {
      console.log(`${name}: would run npm ${trustArgs(name).join(" ")}`)
      continue
    }
    console.log(`${name}: trusting ${repository} .github/workflows/${workflow}`)
    // a moment for the new package to show up, and npm asks for 2 seconds between trust calls
    await new Promise((resolve) => setTimeout(resolve, 2000))
    if (!npm(trustArgs(name))) untrusted.push(name)
  }
  if (untrusted.length > 0) {
    console.error(`\nAdd the trusted publisher of these packages again:`)
    for (const name of untrusted) console.error(`  npm ${trustArgs(name).join(" ")}`)
    process.exit(1)
  }
  if (bootstrapped > 0 && !dryRun) {
    console.log(
      "\nRelease within 2 days with the Publish workflow: npm expires a trusted publisher that " +
        "hasn't published",
    )
  }
}

function usage() {
  console.error(
    "usage: node scripts/npm-publish.mjs plan | pack <dir> | publish <dir> [--dry-run] | bootstrap [--dry-run]",
  )
  process.exit(1)
}

if (command === "plan") await plan()
else if (command === "pack") await pack()
else if (command === "publish") await publish()
else if (command === "bootstrap") await bootstrap()
else usage()
