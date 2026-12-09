// Which test files a change affects, for `vitest --changed [since]`: vitest.config.ts sets this as
// Vitest's provider of changed files (experimental.vcsProvider), and CI runs the tests of a pull
// request with `--changed origin/<its base branch>` (.github/workflows/ci.yml).
//
// By itself, --changed runs the test files that import a changed file, directly or through other
// modules. That misses most of what the tests here do: they run bin/goatly.js (the build in dist/,
// which Git ignores) on a fixture or on an example, whose gatsby-config loads the builds of other
// packages. So this provider reports the files that Git says changed, and with them the test
// files that such a change affects without importing it:
//
//   - a file of a package, except its tests, benchmarks and Markdown (what the Changeset check
//     counts as a change of the package, .changeset/config.json), of a fixture or of an example:
//     all tests of the packages whose tests use it (testInputs)
//   - a file in a package's test directory that no test imports (a test reads or runs it by its
//     path), outside the fixtures: all tests of the package
//   - the lockfile, a package.json, a patch, the Vitest configuration, the CI workflow and this
//     file: all tests. And so does a file that no rule here knows
//   - documentation, the website, the release scripts and workflows, the configuration of the
//     linters: none
//
// Node only: no dependencies.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

// a change of one of these runs every test
const everything = [
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^patches\//,
  // (any of them: what the tests of a package use is read from them, see testInputs)
  /(^|\/)package\.json$/,
  /^vitest\.config\.ts$/,
  /^scripts\/affected-tests\.mjs$/,
  /^\.github\/workflows\/ci\.yml$/,
]

// no test uses these. They are looked at after the packages, the fixtures and the examples, whose
// Markdown files can be the content of a site.
const nothing = [
  /\.md$/,
  /^docs\//,
  /^www\//,
  /^assets\//,
  /^scripts\//,
  /^\.changeset\//,
  /^\.claude\//,
  /^\.github\//,
  /^\.oxfmtrc\.json$/,
  /^\.oxlintrc\.json$/,
  /^knip\.jsonc$/,
  /^LICENSE$/,
]

const dependencyFields = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]

// (as `include` in vitest.config.ts names them)
const isTestFile = (file) => /\.test\.tsx?$/.test(file)

function directories(root, dir) {
  const absolute = path.join(root, dir)
  if (!fs.existsSync(absolute)) return []
  return fs
    .readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
    .map((entry) => `${dir}/${entry.name}`)
    .sort()
}

// the text of the modules in a package's test directory (not of its fixtures): [file, text]
function testSources(root, dir, result = []) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name !== "fixtures" && entry.name !== "node_modules") {
        testSources(root, file, result)
      }
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
      result.push([file, fs.readFileSync(path.join(root, file), "utf8")])
    }
  }
  return result
}

// the project that `file` is in: the deepest of the fixtures, packages and examples
function projectOf(file, projects) {
  let found
  for (const dir of projects) {
    if (file.startsWith(`${dir}/`) && (!found || dir.length > found.length)) found = dir
  }
  return found
}

/**
 * What the tests of each package use besides the modules they import: "packages/<name>" → the
 * directories of the workspace projects (packages, fixtures in packages/<name>/test/fixtures and
 * examples) whose files they run, load or read. It is derived from the workspace, so it follows it:
 *
 *   - the package, and its fixtures
 *   - the projects that the modules in its test directory name by a path, relative to the module
 *     ("../../../examples/blog", "../../goatly/bin/goatly.js") or from the root of the repository
 *     ("examples/blog")
 *   - the workspace dependencies of all of these, and theirs: a fixture or an example loads the
 *     builds of the packages it depends on, a package is built on those it depends on
 */
export function testInputs(root) {
  const packages = directories(root, "packages")
  const fixtures = new Map(packages.map((dir) => [dir, directories(root, `${dir}/test/fixtures`)]))
  const projects = new Set([
    ...packages,
    ...[...fixtures.values()].flat(),
    ...directories(root, "examples"),
  ])

  const manifests = new Map()
  for (const dir of projects) {
    const file = path.join(root, dir, "package.json")
    if (fs.existsSync(file)) manifests.set(dir, JSON.parse(fs.readFileSync(file, "utf8")))
  }
  const byName = new Map([...manifests].map(([dir, manifest]) => [manifest.name, dir]))

  const use = (dir, used) => {
    if (used.has(dir)) return
    used.add(dir)
    const manifest = manifests.get(dir)
    for (const field of dependencyFields) {
      for (const [name, range] of Object.entries(manifest?.[field] ?? {})) {
        if (typeof range !== "string" || !range.startsWith("workspace:")) continue
        // "gatsby": "workspace:goatly@*" is the package goatly under another name
        const alias = /^workspace:(.+)@[^@]*$/.exec(range)
        const dependency = byName.get(alias ? alias[1] : name)
        if (dependency) use(dependency, used)
      }
    }
  }

  const inputs = new Map()
  for (const dir of packages) {
    if (!fs.existsSync(path.join(root, dir, "test"))) continue
    const used = new Set()
    use(dir, used)
    for (const fixture of fixtures.get(dir)) use(fixture, used)
    for (const [file, text] of testSources(root, `${dir}/test`)) {
      const paths = [
        ...Array.from(text.matchAll(/(?:\.\.\/)+[\w.@/-]+/g), ([relative]) =>
          path.posix.join(path.posix.dirname(file), relative),
        ),
        ...Array.from(text.matchAll(/\b(?:packages|examples)\/[\w.@/-]+/g), ([match]) => match),
      ]
      for (const mentioned of paths) {
        const project = projectOf(`${mentioned}/`, projects)
        if (project) use(project, used)
      }
    }
    inputs.set(dir, used)
  }
  return inputs
}

/**
 * The tests that a change of `files` (paths from the root of the repository) selects besides the
 * ones that import a changed file, which Vitest finds:
 *
 *   all       the files that select every test
 *   unknown   the files that select every test because no rule knows them
 *   packages  "packages/<name>" → the files that select all tests of the package
 *
 * `inputs` is testInputs(). `isModule(file)` tells whether a test of the run imports the file
 * (Vitest's module graph).
 */
export function selectTests(files, { inputs, isModule }) {
  const projects = new Set([...inputs.values()].flatMap((used) => [...used]))
  const all = []
  const unknown = []
  const packages = new Map()
  const select = (dir, file) => {
    if (!packages.has(dir)) packages.set(dir, [])
    packages.get(dir).push(file)
  }

  for (const file of files) {
    if (everything.some((pattern) => pattern.test(file))) {
      all.push(file)
      continue
    }
    const [, dir, inPackage] = /^(packages\/[^/]+)\/(.+)$/.exec(file) ?? []
    const project = projectOf(file, projects)
    if (dir && inPackage.startsWith("test/") && !inPackage.startsWith("test/fixtures/")) {
      // Vitest runs a changed test, and the tests that import a changed module. Anything else
      // here is a file that tests use by its path, or a deleted module, which a test that did
      // not change may still import.
      if (!isTestFile(file) && !isModule(file)) select(dir, file)
    } else if (dir && !inPackage.startsWith("test/") && /^bench\/|\.md$/.test(inPackage)) {
      // benchmarks and documentation of a package
    } else if (project) {
      for (const [dir, used] of inputs) if (used.has(project)) select(dir, file)
    } else if (dir || /^examples\/[^/]+\//.test(file)) {
      // a package or an example that no test uses (or a deleted one, whose dependents changed too)
    } else if (!nothing.some((pattern) => pattern.test(file))) {
      unknown.push(file)
    }
  }
  return { all, unknown, packages }
}

// the paths that a Git command prints, NUL-separated (-z) and relative to `root`
function git(root, args) {
  let output
  try {
    output = execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    })
  } catch (error) {
    // no changed files would run no tests: fail instead
    const reason = String(error.stderr || error.message).trim()
    throw new Error(`Cannot find the changed files, git ${args.join(" ")} failed: ${reason}`, {
      cause: error,
    })
  }
  return output.split("\0").filter(Boolean)
}

/**
 * The files that changed (paths from `root`), like Vitest's own Git provider finds them: the
 * commits since the merge base with `since` when it is a commit or a branch, and the staged,
 * unstaged and untracked files. A renamed file is listed under both of its names (--no-renames):
 * what used its old name is affected too. Throws when Git fails, for example because `since` is
 * not in the clone.
 */
export function changedFiles(root, since) {
  const diff = ["diff", "--name-only", "--no-renames", "--relative", "-z"]
  return [
    ...new Set([
      ...(typeof since === "string" ? git(root, [...diff, `${since}...HEAD`]) : []),
      ...git(root, [...diff, "--cached"]),
      ...git(root, ["ls-files", "-z", "--others", "--modified", "--exclude-standard"]),
    ]),
  ]
}

const few = (files) =>
  files.length > 3
    ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more`
    : files.join(", ")

/** @type {import("vitest/node").VCSProvider} */
export const affectedTests = {
  async findChangedFiles({ root, changedSince, resolver }) {
    const changed = changedFiles(root, changedSince)
    if (!changed.length) return []

    // the test files of the run (with the filters of the command line) and the modules they import
    const modules = (await resolver.getDependencies()).map(({ file }) =>
      path.relative(root, file).replaceAll("\\", "/"),
    )
    const graph = new Set(modules)
    const { all, unknown, packages } = selectTests(changed, {
      inputs: testInputs(root),
      isModule: (file) => graph.has(file),
    })

    // (stderr: `vitest list` prints the test files to stdout)
    const since = typeof changedSince === "string" ? ` since ${changedSince}` : ""
    const lines = [`Changed files${since}: ${changed.length}`]
    if (all.length) lines.push(`  all tests: ${few(all)}`)
    if (unknown.length) {
      lines.push(`  all tests: ${few(unknown)} (not known to scripts/affected-tests.mjs)`)
    }
    const everyTest = all.length > 0 || unknown.length > 0
    if (!everyTest) {
      for (const [dir, files] of packages) lines.push(`  all tests of ${dir}: ${few(files)}`)
      lines.push(
        packages.size
          ? "  and the tests that import a changed file"
          : "  only the tests that import a changed file",
      )
    }
    console.error(`${lines.join("\n")}\n`)

    // A test file that is reported as changed runs. Only the test files are: reporting the other
    // modules of a test directory would run the tests of other packages that import them.
    const selected = modules.filter(
      (file) =>
        isTestFile(file) &&
        (everyTest || [...packages.keys()].some((dir) => file.startsWith(`${dir}/test/`))),
    )
    return [...changed, ...selected]
  },
}
