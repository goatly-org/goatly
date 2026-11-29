#!/usr/bin/env node
// Puts the packages in packages/* on npm as an empty placeholder, 0.1.0, published through npm
// trusted publishing (OIDC, no npm token) by .github/workflows/publish.yml: that reserves the name
// goatly, and sets up trusted publishing for the @goatly/* packages before their first release
// (only members of the npm organization goatly can publish in the @goatly scope).
//
//   node scripts/npm-reserve.mjs bootstrap [--dry-run]   once, on a maintainer's machine
//   node scripts/npm-reserve.mjs publish [--dry-run]     the Publish workflow
//
// npm only adds a trusted publisher to a package that already exists, so the first version of each
// package can't come from the workflow. `bootstrap` publishes 0.0.0-bootstrap (dist-tag
// "bootstrap") of each package that isn't on npm yet with your npm login, then makes the package
// trust publish.yml (`npm trust github`: npm 11.15.0 or later, 2FA enabled on the npm account).
// `publish` then publishes 0.1.0 of each package that doesn't have it. Run the workflow within 2
// days of the bootstrap: npm expires a trusted publisher that hasn't published by then.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

const root = path.join(import.meta.dirname, "..")
const registry = "https://registry.npmjs.org"
const repository = "goatly-org/goatly"
const workflow = "publish.yml"
const version = "0.1.0"
const bootstrapVersion = "0.0.0-bootstrap"
const bootstrapTag = "bootstrap"

const [command, ...flags] = process.argv.slice(2)
const dryRun = flags.includes("--dry-run")

// npm is npm.cmd on Windows, which only runs through a shell (no argument here has spaces)
function npm(args, options = {}) {
  const result =
    process.platform === "win32"
      ? spawnSync(["npm", ...args].join(" "), { shell: true, stdio: "inherit", ...options })
      : spawnSync("npm", args, { stdio: "inherit", ...options })
  return result.status === 0
}

function requireNpm(min, feature) {
  const { stdout } =
    process.platform === "win32"
      ? spawnSync("npm --version", { shell: true, encoding: "utf8" })
      : spawnSync("npm", ["--version"], { encoding: "utf8" })
  const current = stdout?.trim() ?? ""
  const parse = (v) => v.split("-")[0].split(".").map(Number)
  const [a, b] = [parse(current), parse(min)]
  const index = a.findIndex((n, i) => n !== b[i])
  if (!current || (index !== -1 && !(a[index] > b[index]))) {
    console.error(`${feature} needs npm ${min} or later (this is npm ${current || "?"})`)
    process.exit(1)
  }
}

// the public packages in packages/*
function packages() {
  const dir = path.join(root, "packages")
  return fs
    .readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const file = path.join(dir, name, "package.json")
      if (!fs.existsSync(file)) return []
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
      return manifest.private ? [] : [manifest]
    })
}

// the versions of `name` on npm, or null when it isn't on npm
async function publishedVersions(name) {
  const response = await fetch(`${registry}/${name.replace("/", "%2f")}`, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`${name}: ${response.url} answered ${response.status}`)
  return Object.keys((await response.json()).versions ?? {})
}

// npm publish of the placeholder package (package.json, README.md and LICENSE, no code) from a
// temporary directory
function publishPlaceholder(manifest, placeholderVersion, args) {
  // npm checks repository.url against the repository in the provenance (public repositories)
  if (!manifest.repository?.url?.includes(`github.com/${repository}`)) {
    throw new Error(`${manifest.name}: repository.url in its package.json must be ${repository}`)
  }
  // npm never takes a version twice: the placeholder can't have the version of the first release
  if (manifest.version === placeholderVersion) {
    throw new Error(
      `${manifest.name}: its package.json is at ${placeholderVersion}, the placeholder's version`,
    )
  }
  // scoped packages are private unless published with access public
  const access = manifest.publishConfig?.access
  if (manifest.name.startsWith("@") && access !== "public") {
    throw new Error(
      `${manifest.name}: its package.json needs "publishConfig": { "access": "public" }`,
    )
  }
  const pkg = {
    name: manifest.name,
    version: placeholderVersion,
    description: `Placeholder: ${manifest.name} (goatly) has no release yet`,
    license: manifest.license,
    repository: manifest.repository,
    ...(access && { publishConfig: { access } }),
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-reserve-"))
  try {
    fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`)
    fs.writeFileSync(
      path.join(dir, "README.md"),
      `# ${manifest.name}\n\nThis version is an empty placeholder: it has no code. ${manifest.name} is part of goatly and has no release yet.\n`,
    )
    fs.copyFileSync(path.join(root, "LICENSE"), path.join(dir, "LICENSE"))
    return npm(["publish", ...args, ...(dryRun ? ["--dry-run"] : [])], { cwd: dir })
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
  "--allow-publish",
  "--yes",
]

async function bootstrap() {
  requireNpm("11.15.0", "npm trust")
  const untrusted = []
  for (const manifest of packages()) {
    const { name } = manifest
    const versions = await publishedVersions(name)
    if (versions) {
      console.log(`${name}: already on npm, skipped`)
      continue
    }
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
  console.log(`\nNow run the Publish workflow, within 2 days (a trusted publisher expires unused)`)
}

async function publish() {
  requireNpm("11.5.1", "Trusted publishing")
  const missing = []
  const failed = []
  for (const manifest of packages()) {
    const { name } = manifest
    const versions = await publishedVersions(name)
    if (!versions) {
      missing.push(name)
      continue
    }
    if (versions.includes(version)) {
      console.log(`${name}@${version}: already on npm`)
      continue
    }
    console.log(`\n${name}: publishing ${name}@${version}`)
    if (!publishPlaceholder(manifest, version, [])) failed.push(name)
  }
  if (missing.length > 0) {
    console.error(
      `\nNot on npm yet: ${missing.join(", ")}. npm only adds a trusted publisher to a package ` +
        `that exists: run \`node scripts/npm-reserve.mjs bootstrap\` (CONTRIBUTING.md, Publishing).`,
    )
  }
  if (failed.length > 0) {
    console.error(
      `\nCould not publish: ${failed.join(", ")}. Check that each package on npmjs.com trusts ` +
        `${repository}, workflow ${workflow}, no environment, allowed to npm publish (Settings, ` +
        `Trusted publishing), and that the configuration hasn't expired (2 days unused).`,
    )
  }
  if (missing.length > 0 || failed.length > 0) process.exit(1)
}

if (command === "bootstrap") await bootstrap()
else if (command === "publish") await publish()
else {
  console.error("usage: node scripts/npm-reserve.mjs bootstrap|publish [--dry-run]")
  process.exit(1)
}
