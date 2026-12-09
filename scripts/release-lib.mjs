// What scripts/version.mjs, scripts/release-pr.mjs and scripts/github-release.mjs share: the public
// packages, their changelogs (CHANGELOG.md, written by `changeset version`), and the version
// strings a release updates besides the package.json files. Node only: no dependencies.
import fs from "node:fs"
import path from "node:path"

export const root = path.join(import.meta.dirname, "..")

// what `changeset version` writes for a package of the fixed group that had no changeset of its own
export const noChanges = "No changes in this release."

export const semver = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`
export const isPrerelease = (version) => version.includes("-")

// the public packages in packages/*: name → { version, dir }
export function publicPackages() {
  const dir = path.join(root, "packages")
  const result = new Map()
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name, "package.json")
    if (!fs.existsSync(file)) continue
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!manifest.private) {
      result.set(manifest.name, { version: manifest.version, dir: path.dirname(file) })
    }
  }
  return result
}

// the section `## <version>` of the CHANGELOG.md in `dir`, without its heading ("" without one)
export function changelogEntry(dir, version) {
  const file = path.join(dir, "CHANGELOG.md")
  if (!fs.existsSync(file)) return ""
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === `## ${version}`)
  if (start === -1) return ""
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## "))
  if (end === -1) end = lines.length
  return lines
    .slice(start + 1, end)
    .join("\n")
    .trim()
}

// where goatly's version is in its source, besides its package.json
export const goatlyVersionFiles = [
  {
    file: "packages/goatly/src/node/bootstrap.ts",
    pattern: /(const GOATLY_VERSION = ")([^"]+)(")/,
  },
  {
    file: "packages/goatly/src/node/build/index.ts",
    pattern: /(const GENERATOR = "goatly )([^"]+)(")/,
  },
]

// `text` of one of goatlyVersionFiles with goatly's version `from` changed to `to`
export function withGoatlyVersion({ file, pattern }, text, from, to) {
  const match = pattern.exec(text)
  if (!match) throw new Error(`${file}: no ${pattern} to write goatly's version to`)
  if (match[2] !== from) throw new Error(`${file} has goatly ${match[2]}, its package.json ${from}`)
  return text.replace(pattern, `$1${to}$3`)
}

// whether withInstallVersions applies to a tracked file: Markdown, but not the changelogs, the
// changesets and .github
export const hasInstallInstructions = (file) =>
  file.endsWith(".md") &&
  path.posix.basename(file) !== "CHANGELOG.md" &&
  !file.startsWith(".changeset/") &&
  !file.startsWith(".github/")

// Markdown `text` with the install instructions naming the new versions of `changes`
// ([{ name, to }]): "gatsby": "npm:goatly@^1.2.3", "goatly's version (1.2.3)",
// "@goatly/redact": "^1.2.3", and a package of the scope under another name, as in an override
// ("lmdb": "npm:@goatly/no-lmdb@^1.2.3"). Prereleases leave them as they are: they name the latest
// release.
export function withInstallVersions(text, changes) {
  const v = String.raw`\d+\.\d+\.\d+`
  for (const { name, to } of changes) {
    if (isPrerelease(to)) continue
    if (name === "goatly") {
      text = text
        .replace(new RegExp(String.raw`(npm:goatly@\^)${v}\b`, "g"), `$1${to}`)
        .replace(new RegExp(String.raw`(goatly's version \()${v}(\))`, "g"), `$1${to}$2`)
    } else if (name.startsWith("@goatly/")) {
      const quoted = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
      text = text
        .replace(new RegExp(String.raw`("${quoted}": "\^)${v}(")`, "g"), `$1${to}$2`)
        .replace(new RegExp(String.raw`(npm:${quoted}@\^)${v}\b`, "g"), `$1${to}`)
    }
  }
  return text
}
