#!/usr/bin/env node
// Drafts the GitHub release of the versions the Publish workflow (.github/workflows/publish.yml)
// staged on npm, with their changelog entries ("Releases" in CONTRIBUTING.md).
//
//   node scripts/github-release.mjs <name@version> ... [--dry-run]
//
// One release per version (goatly and the @goatly/* packages share theirs: `fixed` in
// .changeset/config.json), on the tag of its first package, named after it ("goatly 0.4.0"), with
// each package's entry of CHANGELOG.md. A prerelease is marked as one. The release is a draft:
// publish it once the versions are approved on npm (staged versions aren't public until then). A
// release of the tag that exists already (a re-run) is left as it is.
//
// It needs GITHUB_TOKEN (contents: write) and GITHUB_REPOSITORY, which GitHub Actions sets; with
// --dry-run it only prints the releases.
import fs from "node:fs"
import { changelogEntry, noChanges, publicPackages } from "./release-lib.mjs"

const args = process.argv.slice(2)
const dryRun = args.includes("--dry-run")
const ids = args.filter((arg) => !arg.startsWith("--"))
if (ids.length === 0) {
  console.error("usage: node scripts/github-release.mjs <name@version> ... [--dry-run]")
  process.exit(1)
}

const api = process.env.GITHUB_API_URL ?? "https://api.github.com"
const repository = process.env.GITHUB_REPOSITORY
const token = process.env.GITHUB_TOKEN
if (!dryRun && (!repository || !token)) {
  console.error("GITHUB_REPOSITORY and GITHUB_TOKEN must be set (or use --dry-run)")
  process.exit(1)
}

async function github(method, url, body) {
  const response = await fetch(`${api}/repos/${repository}${url}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  })
  if (!response.ok) {
    throw new Error(`${method} ${url}: ${response.status} ${await response.text()}`)
  }
  return response.json()
}

// the tags of the existing releases, drafts included (the tags endpoint doesn't find drafts)
async function releasedTags() {
  const tags = new Set()
  for (let page = 1; ; page++) {
    const releases = await github("GET", `/releases?per_page=100&page=${page}`)
    for (const release of releases) tags.add(release.tag_name)
    if (releases.length < 100) return tags
  }
}

const packages = publicPackages()
// name@version → { name, version }, by version, in the order given (the Publish workflow gives
// them in dependency order: goatly first)
const byVersion = new Map()
for (const id of ids) {
  const at = id.lastIndexOf("@")
  const [name, version] = [id.slice(0, at), id.slice(at + 1)]
  if (at <= 0 || !packages.has(name)) throw new Error(`${id}: not name@version of a public package`)
  if (!byVersion.has(version)) byVersion.set(version, [])
  byVersion.get(version).push({ name, version })
}

const npmLink = ({ name, version }) =>
  `[\`${name}@${version}\`](https://www.npmjs.com/package/${name}/v/${version})`

const existing = dryRun ? new Set() : await releasedTags()
const summary = []
for (const [version, released] of byVersion) {
  const lead = released.find((p) => p.name === "goatly") ?? released[0]
  const tag = `${lead.name}@${version}`
  if (existing.has(tag)) {
    console.log(`${tag}: has a release already`)
    continue
  }
  const sections = []
  const unchanged = []
  for (const pkg of released) {
    const entry = changelogEntry(packages.get(pkg.name).dir, version)
    if (!entry || entry === noChanges) unchanged.push(pkg)
    else sections.push(`## ${pkg.name}\n\n${entry}`)
  }
  let body = `On npm: ${released.map(npmLink).join(", ")}`
  if (sections.length > 0) body += `\n\n${sections.join("\n\n")}`
  if (unchanged.length > 0) {
    body += `\n\nNo changes of their own: ${unchanged.map((p) => `\`${p.name}\``).join(", ")}.`
  }
  const release = {
    tag_name: tag,
    name: `${lead.name} ${version}`,
    body,
    draft: true,
    prerelease: version.includes("-"),
  }
  if (dryRun) {
    console.log(`--- ${release.name} (${tag}, draft${release.prerelease ? ", prerelease" : ""})`)
    console.log(body)
    continue
  }
  const { html_url: url } = await github("POST", "/releases", release)
  console.log(`${tag}: drafted ${url}`)
  summary.push(`- [${release.name}](${url})`)
}

if (summary.length > 0 && process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Draft releases\n\n${summary.join("\n")}\n\n` +
      "Publish them once the versions are approved on npm.\n",
  )
}
