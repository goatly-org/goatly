// Reads the packages' changelogs (CHANGELOG.md, written by `changeset version`), for
// scripts/version.mjs and scripts/github-release.mjs.
import fs from "node:fs"
import path from "node:path"

export const root = path.join(import.meta.dirname, "..")

// what `changeset version` writes for a package of the fixed group that had no changeset of its own
export const noChanges = "No changes in this release."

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
