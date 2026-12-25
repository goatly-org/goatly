// Whether the changes since a commit or branch affect the prebuilt addons of @goatly/image, and why:
//
//   node scripts/image-addon-changes.mjs origin/develop
//
// The Changes job of CI runs it on a pull request, which skips the image-prebuilt jobs when nothing
// here is affected (.github/workflows/ci.yml). They build and test the addons on each platform, so
// what counts is what is specific to a platform: @goatly/image, the example its tests use, and from
// the files that every dependency update changes (the lockfile, the package.json files and
// pnpm-workspace.yaml), only the parts that decide what the addons link and how it is installed.
// The other dependencies (React, Vite, tsdown) are tested with the addon of the Image (libvips) job,
// and on every platform once the change lands on develop.
//
// Node only: no dependencies (the job installs none).
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { changedFiles } from "./affected-tests.mjs"

// the lines below the line `key` of a YAML text that are indented deeper than it
function block(text, key) {
  const lines = text.split("\n")
  const start = lines.indexOf(key)
  if (start === -1) return undefined
  const indent = key.search(/\S/)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => line.trim() !== "" && line.search(/\S/) <= indent)
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trimEnd()
}

/**
 * What pnpm-lock.yaml says about the dependencies that @goatly/image is published with: their
 * versions, and the packages of sharp's libvips (@img/*) with their checksums. Throws when it isn't
 * there, for example because the format of the lockfile changed.
 */
export function lockedAddonDependencies(lockfile) {
  const importer = block(lockfile, "  packages/goatly-image:")
  const locked = ["    dependencies:", "    optionalDependencies:"].map((key) =>
    block(importer ?? "", key),
  )
  // (each entry ends with an empty line)
  const libvips = lockfile
    .split("\n\n")
    .filter((entry) => /^ {2}'@img\/[^']+':\n {4}resolution:/.test(entry))
  if (locked.includes(undefined) || !libvips.length) {
    throw new Error("Cannot find the dependencies of packages/goatly-image in pnpm-lock.yaml")
  }
  return [...locked, ...libvips].join("\n\n")
}

const manifestWithoutDevDependencies = (text) => {
  const { devDependencies: _, ...manifest } = JSON.parse(text)
  return JSON.stringify(manifest)
}

// the files of which only a part matters, and that part
const parts = new Map([
  ["pnpm-lock.yaml", lockedAddonDependencies],
  // (the overrides show in the lockfile)
  ["pnpm-workspace.yaml", (text) => block(text, "supportedArchitectures:")],
  // the version of pnpm
  ["package.json", (text) => JSON.parse(text).packageManager],
  ["packages/goatly-image/package.json", manifestWithoutDevDependencies],
])

const inputs = [
  /^packages\/goatly-image\/(?!bench\/)(?!.*\.md$)/,
  /^examples\/gallery-libvips\/(?!.*\.md$)/,
  /^\.github\/workflows\/ci\.yml$/,
]

// the test sites: their dependencies are gatsby plugins and React
const siteManifest =
  /^(packages\/goatly-image\/test\/fixtures\/[^/]+|examples\/gallery-libvips)\/package\.json$/

/**
 * The files among `files` (paths from the root of the repository) whose change affects the addons.
 * `before(file)` and `after(file)` are the texts of a file, undefined where it doesn't exist.
 */
export function addonChanges(files, { before, after }) {
  return files.filter((file) => {
    const part = parts.get(file)
    if (part) {
      const [old, now] = [before(file), after(file)]
      return old === undefined || now === undefined || part(old) !== part(now)
    }
    return !siteManifest.test(file) && inputs.some((pattern) => pattern.test(file))
  })
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, "..")
  const since = process.argv[2]
  if (!since) throw new Error("Usage: node scripts/image-addon-changes.mjs <commit or branch>")
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  const base = git("merge-base", since, "HEAD").trim()
  const changes = addonChanges(changedFiles(root, since), {
    before: (file) =>
      git("ls-tree", "--name-only", base, "--", file) ? git("show", `${base}:${file}`) : undefined,
    after: (file) => {
      const absolute = path.join(root, file)
      return fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : undefined
    },
  })
  const summary = changes.length
    ? `The image addon is affected by ${changes.join(", ")}`
    : "No change to the image addon: the image-prebuilt jobs are skipped"
  console.log(summary)
  if (process.env.GITHUB_OUTPUT && changes.length) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "image=true\n")
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
  }
}
