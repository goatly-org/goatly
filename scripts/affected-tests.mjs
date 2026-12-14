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
// A test file that is not in the test directory of a package (scripts/test) runs whenever a file
// changed: the rules know nothing about what it uses.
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
  // the release scripts, by name: a new script is not known, and runs every test
  /^scripts\/(github-release|npm-publish|release-lib|release-pr|version)\.mjs$/,
  // (the tests there run whenever a file changed)
  /^scripts\/test\//,
  /^\.changeset\//,
  /^\.claude\//,
  // (ci.yml runs every test, above; an action or a script there is not known)
  /^\.github\/workflows\/[^/]+\.yml$/,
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

// a test file, as `include` in vitest.config.ts names them (scripts/test/affected-tests.test.ts
// checks that Vitest runs no file that this does not match)
export const isTestFile = (file) => /\.test\.tsx?$/.test(file)

const moduleExtensions = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]

function directories(root, dir) {
  const absolute = path.join(root, dir)
  if (!fs.existsSync(absolute)) return []
  return fs
    .readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
    .map((entry) => `${dir}/${entry.name}`)
    .sort()
}

// the files of a package's test directory, without its fixtures
function testDirectoryFiles(root, dir, result = []) {
  if (!fs.existsSync(path.join(root, dir))) return result
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`
    if (!entry.isDirectory()) result.push(file)
    else if (entry.name !== "fixtures" && entry.name !== "node_modules") {
      testDirectoryFiles(root, file, result)
    }
  }
  return result
}

// The module in a test directory (not in its fixtures) that a path names, with or without its
// extension: a module that the tests of another package import.
function testModule(root, mentioned) {
  if (!/^packages\/[^/]+\/test\/(?!fixtures\/)/.test(mentioned)) return undefined
  const candidates = [mentioned, `${mentioned}/index`].flatMap((file) =>
    moduleExtensions.map((extension) => file + extension),
  )
  return candidates.find((file) =>
    fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile(),
  )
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
 *     ("examples/blog"). A module in the test directory of another package that they name
 *     ("../../goatly/test/e2e-helpers") is read like one of their own: what it names is used too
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
    const modules = testDirectoryFiles(root, `${dir}/test`).filter((file) =>
      moduleExtensions.includes(path.extname(file)),
    )
    // (the list grows: the modules of other test directories that these name)
    for (const file of modules) {
      const text = fs.readFileSync(path.join(root, file), "utf8")
      // a relative path is from the directory of the module, or from one above it up to the
      // package (path.resolve(packageDirectory, "../goatly/bin/goatly.js")): all of them are tried
      const bases = []
      for (let base = path.posix.dirname(file); base.includes("/");) {
        bases.push(base)
        base = path.posix.dirname(base)
      }
      const paths = [
        ...Array.from(text.matchAll(/(?:\.\.\/)+[\w.@/-]+/g), ([relative]) =>
          bases.map((base) => path.posix.join(base, relative)),
        ).flat(),
        ...Array.from(text.matchAll(/\b(?:packages|examples)\/[\w.@/-]+/g), ([match]) => match),
      ]
      for (const mentioned of paths) {
        const project = projectOf(`${mentioned}/`, projects)
        if (project) use(project, used)
        const module = testModule(root, mentioned)
        if (module && !modules.includes(module)) modules.push(module)
      }
    }
    inputs.set(dir, used)
  }
  return inputs
}

/**
 * The modules in the test directories (not in their fixtures) that a module there imports by a
 * relative path, with and without their extensions: a test of another Vitest project than the
 * run's can import one (`pnpm test:e2e --changed` sees only the imports of the e2e tests), and a
 * deleted module that a test still imports is listed too. Paths from the root of the repository.
 */
export function importedTestModules(root) {
  const imported = new Set()
  for (const dir of directories(root, "packages")) {
    for (const file of testDirectoryFiles(root, `${dir}/test`)) {
      if (!moduleExtensions.includes(path.extname(file)) || !path.extname(file)) continue
      const text = fs.readFileSync(path.join(root, file), "utf8")
      const specifiers = text.matchAll(
        /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g,
      )
      for (const [, specifier] of specifiers) {
        const module = path.posix.join(path.posix.dirname(file), specifier)
        for (const candidate of [module, `${module}/index`])
          for (const extension of moduleExtensions) imported.add(candidate + extension)
      }
    }
  }
  return imported
}

/**
 * The tests that a change of `files` (paths from the root of the repository) selects besides the
 * ones that import a changed file, which Vitest finds:
 *
 *   all       the files that select every test
 *   unknown   the files that select every test because no rule knows them
 *   packages  "packages/<name>" → the files that select all tests of the package
 *
 * `inputs` is testInputs(). `isModule(file)` tells whether a test imports the file (Vitest's
 * module graph of the run, and importedTestModules()).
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
    // the test files of the run (with the filters of the command line) and the modules they import
    const modules = (await resolver.getDependencies()).map(({ file }) =>
      path.relative(root, file).replaceAll("\\", "/"),
    )
    // --changed makes Vitest pass when it runs no test file (passWithNoTests). That is right when
    // a change affects no test, and wrong when the filters of the command line match no test file:
    // a step of CI that names a test file that was renamed would pass without it.
    if (!modules.some(isTestFile)) {
      throw new Error("No test files found: the filters of the command line match none")
    }
    const changed = changedFiles(root, changedSince)
    if (!changed.length) return []
    // (and the modules that tests outside the run import: the tests of the other project)
    const graph = new Set([...modules, ...importedTestModules(root)])
    const inputs = testInputs(root)
    const { all, unknown, packages } = selectTests(changed, {
      inputs,
      isModule: (file) => graph.has(file),
    })
    const everyTest = all.length > 0 || unknown.length > 0

    // A test file that is reported as changed runs. Only test files are reported: the other
    // modules of a test directory would run the tests of other packages that import them. They
    // are listed from the file system, so that this does not depend on what Vitest's graph has.
    const packageOf = (file) => /^(packages\/[^/]+)\/test\//.exec(file)?.[1]
    const tests = new Set(modules.filter(isTestFile))
    for (const dir of inputs.keys()) {
      for (const file of testDirectoryFiles(root, `${dir}/test`))
        if (isTestFile(file)) tests.add(file)
    }
    // the rules know what the tests of a package use, and nothing about a test anywhere else: it
    // always runs
    const always = [...tests].filter((file) => !inputs.has(packageOf(file)))
    const selected = [...tests].filter(
      (file) => everyTest || always.includes(file) || packages.has(packageOf(file)),
    )

    // (stderr: `vitest list` prints the test files to stdout)
    const since = typeof changedSince === "string" ? ` since ${changedSince}` : ""
    const lines = [`Changed files${since}: ${changed.length}`]
    if (all.length) lines.push(`  all tests: ${few(all)}`)
    if (unknown.length) {
      lines.push(`  all tests: ${few(unknown)} (not known to scripts/affected-tests.mjs)`)
    }
    if (!everyTest) {
      for (const [dir, files] of packages) lines.push(`  all tests of ${dir}: ${few(files)}`)
      if (always.length) lines.push(`  always: ${few(always)}`)
      lines.push("  and the tests that import a changed file")
    }
    console.error(`${lines.join("\n")}\n`)

    // (for every test, Vitest is also told that its configuration changed: it then runs every test
    // file of the run itself, whatever its name)
    return [...changed, ...selected, ...(everyTest ? ["vitest.config.ts"] : [])]
  },
}
