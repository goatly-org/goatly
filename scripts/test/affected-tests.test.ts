import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { changedFiles, isTestFile, selectTests, testInputs } from "../affected-tests.mjs"

const root = path.resolve(import.meta.dirname, "../..")

const temporary: string[] = []
afterAll(() => {
  for (const dir of temporary) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      // (Windows can't remove a directory that a process that just exited still holds)
      if (process.platform !== "win32") throw e
    }
  }
})

/** a directory with `files` (path → text, or an object written as JSON) */
function directory(files: Record<string, unknown>) {
  // (with long names: Vitest finds the test files by them, and lists them relative to the working
  // directory, which would otherwise keep the 8.3 short names of %TEMP% on Windows)
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-affected-")))
  temporary.push(dir)
  write(dir, files)
  return dir
}

function write(dir: string, files: Record<string, unknown>) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(
      path.join(dir, file),
      typeof content === "string" ? content : JSON.stringify(content),
    )
  }
}

/**
 * A workspace like this one, with tests that use files they don't import:
 *
 *   core     a unit test that imports its source, and an e2e test that (in a real workspace) would
 *            run its build on the fixture
 *   plugin   depends on core, with an e2e test
 *   tools    its test uses examples/blog by a path, and the example depends on plugin
 */
const workspace = {
  "packages/core/package.json": { name: "core" },
  "packages/core/README.md": "# core\n",
  "packages/core/src/index.ts": "export const one = 1\n",
  "packages/core/bench/speed.mjs": "",
  "packages/core/test/unit.test.ts": `import { expect, it } from "vitest"
import { one } from "../src/index"
it("is one", () => expect(one).toBe(1))
`,
  "packages/core/test/cli.e2e.test.ts": `import { expect, it } from "vitest"
import { fixture } from "./helpers"
it("builds the fixture", () => expect(fixture).toContain("site"))
`,
  "packages/core/test/helpers.ts": `import path from "node:path"
export const fixture = path.resolve(import.meta.dirname, "fixtures/site")
`,
  "packages/core/test/fixtures/site/package.json": {
    name: "site-fixture",
    dependencies: { core: "workspace:*" },
  },
  "packages/core/test/fixtures/site/content/post.md": "# A post\n",
  "packages/plugin/package.json": {
    name: "@scope/plugin",
    devDependencies: { core: "workspace:*" },
    peerDependencies: { core: "*" },
  },
  "packages/plugin/src/index.ts": "export const two = 2\n",
  "packages/plugin/test/plugin.e2e.test.ts": `import { expect, it } from "vitest"
it("builds a site with the plugin", () => expect(true).toBe(true))
`,
  "packages/tools/package.json": { name: "tools" },
  "packages/tools/test/tools.test.ts": `import path from "node:path"
import { expect, it } from "vitest"
const site = path.resolve(import.meta.dirname, "../../../examples/blog")
it("reads the example", () => expect(site).toContain("blog"))
`,
  // (an alias, like "gatsby": "workspace:goatly@*")
  "examples/blog/package.json": {
    name: "example-blog",
    dependencies: { "the-plugin": "workspace:@scope/plugin@*" },
  },
  "examples/blog/content/post.md": "# A post\n",
  "examples/unused/package.json": { name: "example-unused" },
  "docs/guide.md": "# Guide\n",
}

const sorted = (inputs: Map<string, Set<string>>) =>
  Object.fromEntries([...inputs].map(([dir, used]) => [dir, [...used].sort()]))

describe("affected tests: what the tests of a package use", () => {
  it("is the package, its fixtures, the projects its tests name by a path, and their workspace dependencies", () => {
    expect(sorted(testInputs(directory(workspace)))).toEqual({
      "packages/core": ["packages/core", "packages/core/test/fixtures/site"],
      "packages/plugin": ["packages/core", "packages/plugin"],
      "packages/tools": ["examples/blog", "packages/core", "packages/plugin", "packages/tools"],
    })
  })

  it("finds a project named from the root of the repository, and a fixture of another package", () => {
    const dir = directory({
      ...workspace,
      "packages/tools/test/tools.test.ts": `const example = "examples/unused"
const fixture = new URL("../../core/test/fixtures/site/", import.meta.url)
`,
    })
    expect(sorted(testInputs(dir))["packages/tools"]).toEqual([
      "examples/unused",
      "packages/core",
      "packages/core/test/fixtures/site",
      "packages/tools",
    ])
  })

  it("reads a module of another package's test directory that the tests name, and paths from the package", () => {
    const dir = directory({
      ...workspace,
      // a helper of core that the tests of plugin import: what it names, they use
      "packages/core/test/sites.ts": `export const example = "../../../examples/unused"\n`,
      "packages/plugin/test/plugin.e2e.test.ts": `import { example } from "../../core/test/sites"\n`,
      // a path from the package, not from the module
      "packages/tools/test/nested/tools.test.ts": `import path from "node:path"
const packageDirectory = path.resolve(import.meta.dirname, "../..")
const plugin = path.resolve(packageDirectory, "../plugin/dist/index.js")
`,
    })
    const inputs = sorted(testInputs(dir))
    expect(inputs["packages/plugin"]).toEqual([
      "examples/unused",
      "packages/core",
      "packages/plugin",
    ])
    expect(inputs["packages/tools"]).toContain("packages/plugin")
  })

  // The rules select the test files by their place and name. A test file anywhere else would be
  // left out by them: change the rules (and the tests here) with `include` in vitest.config.ts.
  it("knows every test file that Vitest runs in this repository", () => {
    const vitest = path.join(root, "node_modules/vitest/vitest.mjs")
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
    )
    const listed = projectFiles(
      execFileSync(process.execPath, [vitest, "list", "--filesOnly"], {
        cwd: root,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    )
    const files = listed.map(({ file }) => file)
    expect(files.length).toBeGreaterThan(100)
    expect(
      files.filter((name) => !isTestFile(name) || !/^(packages\/[^/]+|scripts)\/test\//.test(name)),
    ).toEqual([])
    // each in one project, by its name: `pnpm test:unit` and `pnpm test:e2e` together run all
    expect(new Set(files).size).toBe(files.length)
    expect(
      listed.filter(
        ({ project, file }) => project !== (/\.e2e\.test\.tsx?$/.test(file) ? "e2e" : "unit"),
      ),
    ).toEqual([])
  })

  it("knows what the tests of this repository use", () => {
    const inputs = testInputs(root)
    const packages = fs
      .readdirSync(path.join(root, "packages"))
      .filter((name) => fs.existsSync(path.join(root, "packages", name, "test")))
      .map((name) => `packages/${name}`)
    expect([...inputs.keys()].sort()).toEqual(packages.sort())
    // every package is built on goatly, and its tests run goatly's build
    for (const [dir, used] of inputs)
      expect([...used]).toEqual(expect.arrayContaining([dir, "packages/goatly"]))

    // the kitchen-sink fixture builds with the sqlite datastore, the e2e tests build examples
    expect([...inputs.get("packages/goatly")!]).toEqual(
      expect.arrayContaining([
        "packages/goatly-datastore-sqlite",
        "packages/goatly/test/fixtures/kitchen-sink",
        "examples/blog",
        "examples/gallery",
      ]),
    )
    expect([...inputs.get("packages/goatly-image")!]).toEqual(
      expect.arrayContaining(["examples/gallery", "examples/gallery-libvips"]),
    )
    // no test of goatly uses the other packages, nor the benchmark sites
    for (const unused of [
      "packages/goatly-redact",
      "packages/goatly-devtools",
      "examples/benchmark",
    ]) {
      expect(inputs.get("packages/goatly")!.has(unused)).toBe(false)
    }
    expect(inputs.get("packages/goatly-redact")!.has("packages/goatly-devtools")).toBe(false)
  })
})

describe("affected tests: what a change selects", () => {
  const inputs = new Map([
    ["packages/core", new Set(["packages/core", "packages/core/test/fixtures/site"])],
    ["packages/plugin", new Set(["packages/plugin", "packages/core"])],
    [
      "packages/tools",
      new Set(["packages/tools", "examples/blog", "packages/plugin", "packages/core"]),
    ],
  ])
  const modules = new Set(["packages/core/test/unit.test.ts", "packages/core/test/helpers.ts"])
  const select = (files: string[]) => {
    const { all, unknown, packages } = selectTests(files, {
      inputs,
      isModule: (file: string) => modules.has(file),
    })
    return { all, unknown, packages: Object.fromEntries(packages) }
  }
  const none = { all: [], unknown: [], packages: {} }

  it("selects the tests of the packages that use a changed package", () => {
    expect(select(["packages/plugin/src/index.ts"]).packages).toEqual({
      "packages/plugin": ["packages/plugin/src/index.ts"],
      "packages/tools": ["packages/plugin/src/index.ts"],
    })
    // also for files that only the build or the published package has
    for (const file of ["bin/core.js", "tsdown.config.ts", "types/index.d.ts", "native/lib.rs"]) {
      const changed = `packages/core/${file}`
      expect(select([changed])).toEqual({
        ...none,
        packages: {
          "packages/core": [changed],
          "packages/plugin": [changed],
          "packages/tools": [changed],
        },
      })
    }
  })

  it("selects the tests of the packages that use a changed fixture or example, whatever the file", () => {
    expect(select(["packages/core/test/fixtures/site/content/post.md"]).packages).toEqual({
      "packages/core": ["packages/core/test/fixtures/site/content/post.md"],
    })
    expect(select(["examples/blog/content/post.md", "examples/blog/src/pages/index.tsx"])).toEqual({
      ...none,
      packages: {
        "packages/tools": ["examples/blog/content/post.md", "examples/blog/src/pages/index.tsx"],
      },
    })
  })

  it("leaves the tests and the modules they import to Vitest, and selects the package for its other files", () => {
    expect(
      select([
        "packages/core/test/unit.test.ts",
        "packages/core/test/helpers.ts",
        // a test that is not in the run (a filter on the command line), or that was deleted
        "packages/core/test/other.test.tsx",
      ]),
    ).toEqual(none)
    // read or run by a path, or a deleted module that a test may still import
    expect(select(["packages/core/test/data.json", "packages/core/test/old-helpers.ts"])).toEqual({
      ...none,
      packages: {
        "packages/core": ["packages/core/test/data.json", "packages/core/test/old-helpers.ts"],
      },
    })
  })

  it("selects every test for what all of them depend on, and for files it doesn't know", () => {
    const all = [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "package.json",
      "packages/plugin/package.json",
      "examples/unused/package.json",
      "www/package.json",
      "patches/some-package@1.0.0.patch",
      "vitest.config.ts",
      "scripts/affected-tests.mjs",
      ".github/workflows/ci.yml",
    ]
    expect(select(all)).toEqual({ ...none, all })
    const unknown = [
      ".gitattributes",
      "tsconfig.json",
      "tools/generate.mjs",
      "packages/notes.txt",
      "scripts/new-script.mjs",
      ".github/actions/setup/action.yml",
    ]
    expect(select(unknown)).toEqual({ ...none, unknown })
  })

  it("selects nothing for documentation, benchmarks, the website and what only releases and linters use", () => {
    expect(
      select([
        "README.md",
        "AGENTS.md",
        "docs/datastores.md",
        "docs/images/build.png",
        "packages/core/README.md",
        "packages/core/docs/guide.md",
        "packages/core/bench/speed.mjs",
        "examples/unused/gatsby-config.ts",
        "examples/README.md",
        "packages/unused/src/index.ts",
        "www/src/pages/index.tsx",
        "assets/brand/logo.svg",
        "scripts/version.mjs",
        "scripts/test/affected-tests.test.ts",
        ".changeset/quick-goats-run.md",
        ".changeset/config.json",
        ".github/workflows/publish.yml",
        ".oxlintrc.json",
        ".oxfmtrc.json",
        "knip.jsonc",
        "LICENSE",
      ]),
    ).toEqual(none)
  })
})

/** the lines of `vitest list --filesOnly`: "[project] file", the project's name and the file */
function projectFiles(stdout: string) {
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [, project, file] = /^\[(\w+)\] (.+)$/.exec(line) ?? [undefined, undefined, line]
      return { project, file: file.replaceAll("\\", "/") }
    })
}

// `vitest list --changed` in a repository of its own, with this repository's vitest.config.ts: the
// provider is an experimental option of Vitest, and without it --changed would silently run
// fewer tests
// (a test starts Vitest up to 9 times: seconds each on Windows)
describe("affected tests: vitest --changed", { timeout: 60_000 }, () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

  function repository() {
    const dir = directory(workspace)
    for (const file of ["vitest.config.ts", "scripts/affected-tests.mjs"]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.copyFileSync(path.join(root, file), path.join(dir, file))
    }
    // the config imports vitest/config
    fs.mkdirSync(path.join(dir, "node_modules"))
    fs.symlinkSync(
      fs.realpathSync(path.join(root, "node_modules/vitest")),
      path.join(dir, "node_modules/vitest"),
      "junction",
    )
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n")
    git(dir, "init", "--quiet", "--initial-branch=main")
    commit(dir, "base")
    return dir
  }

  function commit(dir: string, message: string) {
    git(dir, "add", "--all")
    const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"]
    git(dir, ...identity, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message)
  }

  /** the test files that `vitest list --changed <since>` prints, and what the provider reports */
  function affected(dir: string, since: string, ...filters: string[]) {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
    )
    const vitest = path.join(dir, "node_modules/vitest/vitest.mjs")
    try {
      const stdout = execFileSync(
        process.execPath,
        [vitest, "list", "--changed", since, "--filesOnly", ...filters],
        { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      )
      return projectFiles(stdout)
        .map(({ file }) => file)
        .sort()
    } catch (e: any) {
      throw new Error(`vitest list --changed ${since} failed:\n${e.stdout}\n${e.stderr}`, {
        cause: e,
      })
    }
  }

  const tests = {
    unit: "packages/core/test/unit.test.ts",
    cli: "packages/core/test/cli.e2e.test.ts",
    plugin: "packages/plugin/test/plugin.e2e.test.ts",
    tools: "packages/tools/test/tools.test.ts",
  }

  it("runs the tests that use a changed file, with the ones that import one", () => {
    const dir = repository()
    // working tree: a package that two test directories use, and a module that one test imports
    write(dir, {
      "packages/plugin/src/index.ts": "export const two = 1 + 1\n",
      "packages/core/test/helpers.ts": `export const fixture = "fixtures/site"\n`,
    })
    expect(affected(dir, "HEAD")).toEqual([tests.cli, tests.plugin, tests.tools])

    // commits since a branch: a source file of core, which only the unit test imports
    git(dir, "checkout", "--quiet", "--", ".")
    git(dir, "checkout", "--quiet", "-b", "change")
    write(dir, { "packages/core/src/index.ts": "export const one = 2 - 1\n" })
    commit(dir, "change core")
    expect(affected(dir, "main")).toEqual([tests.cli, tests.unit, tests.plugin, tests.tools].sort())
  })

  it("runs no test for a change that no test uses, and every test for a file it doesn't know", () => {
    const dir = repository()
    write(dir, {
      "docs/guide.md": "# The guide\n",
      "packages/core/README.md": "# Core\n",
      "packages/core/bench/speed.mjs": "// faster\n",
      "examples/unused/gatsby-config.ts": "export default {}\n",
    })
    expect(affected(dir, "HEAD")).toEqual([])
    write(dir, { "tools/generate.mjs": "" })
    expect(affected(dir, "HEAD")).toEqual(Object.values(tests).sort())
  })

  it("runs a test outside the packages for any change, and fails when the filters match no test file", () => {
    const dir = repository()
    const check = "scripts/test/check.test.ts"
    write(dir, { [check]: `import { it } from "vitest"\nit("checks", () => {})\n` })
    commit(dir, "a test of the scripts")
    expect(affected(dir, "HEAD")).toEqual([])
    write(dir, { "docs/guide.md": "# The guide\n" })
    expect(affected(dir, "HEAD")).toEqual([check])
    // (the filter of the command line still applies)
    expect(affected(dir, "HEAD", "packages/core")).toEqual([])
    // and so does the project of `pnpm test:unit` and `pnpm test:e2e`
    write(dir, { "packages/plugin/src/index.ts": "export const two = 1 + 1\n" })
    expect(affected(dir, "HEAD", "--project", "e2e")).toEqual([tests.plugin])
    expect(affected(dir, "HEAD", "--project", "unit")).toEqual([tests.tools, check])
    git(dir, "checkout", "--quiet", "--", "packages/plugin")
    // a module that only the tests of the other project import selects no test of this one: the
    // unit tests don't use it by its path
    write(dir, { "packages/core/test/helpers.ts": `export const fixture = "fixtures/site"\n` })
    expect(affected(dir, "HEAD", "--project", "unit")).toEqual([check])
    expect(affected(dir, "HEAD", "--project", "e2e")).toEqual([tests.cli])
    git(dir, "checkout", "--quiet", "--", "packages/core")
    // every test: also the ones that the rules don't list
    write(dir, { "tools/generate.mjs": "" })
    expect(affected(dir, "HEAD")).toEqual([...Object.values(tests), check].sort())
    // --changed makes Vitest pass without test files: a filter that matches none must not
    expect(() => affected(dir, "HEAD", "packages/renamed")).toThrow(/No test files found/)
  })

  it("lists a renamed file under both of its names, and fails for a commit that the clone lacks", () => {
    const dir = repository()
    fs.renameSync(path.join(dir, "packages/core/src/index.ts"), path.join(dir, "docs/index.md"))
    commit(dir, "rename")
    fs.writeFileSync(path.join(dir, "untracked.txt"), "")
    expect(changedFiles(dir, "HEAD~1").sort()).toEqual([
      "docs/index.md",
      "packages/core/src/index.ts",
      "untracked.txt",
    ])
    expect(changedFiles(dir, true)).toEqual(["untracked.txt"])
    expect(() => changedFiles(dir, "origin/develop")).toThrow(/Cannot find the changed files/)
  })
})
