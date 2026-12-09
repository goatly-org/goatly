import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { hasInstallInstructions, withInstallVersions } from "../release-lib.mjs"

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

describe("withInstallVersions", () => {
  const release = [
    { name: "goatly", to: "0.4.0" },
    { name: "@goatly/redact", to: "0.4.0" },
    { name: "@goatly/no-lmdb", to: "0.4.0" },
  ]

  it("writes the new versions to goatly's install instructions", () => {
    const text = [
      '"gatsby": "npm:goatly@^0.3.1",',
      "goatly's version (0.3.1) does not satisfy",
      "`yarn add gatsby@npm:goatly@^0.3.1`",
    ].join("\n")
    expect(withInstallVersions(text, release)).toBe(
      [
        '"gatsby": "npm:goatly@^0.4.0",',
        "goatly's version (0.4.0) does not satisfy",
        "`yarn add gatsby@npm:goatly@^0.4.0`",
      ].join("\n"),
    )
  })

  it("writes the new versions to a dependency on a package of the scope", () => {
    expect(withInstallVersions('"@goatly/redact": "^0.3.1",', release)).toBe(
      '"@goatly/redact": "^0.4.0",',
    )
  })

  it("writes the new versions to a package of the scope under another name (an override)", () => {
    // packages/goatly-no-lmdb/README.md: each package manager's override, in JSON, YAML and a shell
    // command
    const text = [
      '`"gatsby-core-utils": { "lmdb": "npm:@goatly/no-lmdb@^0.3.1" }`',
      '  "gatsby-core-utils>lmdb": "npm:@goatly/no-lmdb@^0.3.1"',
      "npm pkg set 'overrides.gatsby-core-utils.lmdb=npm:@goatly/no-lmdb@^0.3.1'",
    ].join("\n")
    expect(withInstallVersions(text, release)).toBe(text.replaceAll("^0.3.1", "^0.4.0"))
  })

  it("leaves the packages that the release doesn't change, and other text, as they are", () => {
    const text = [
      '"lmdb": "npm:@goatly/no-lmdb@^0.3.1"',
      '"lmdb": "npm:@goatly/no-lmdb-next@^0.3.1"',
      '"@goatly/image": "^0.3.1"',
      "npm:@goatly/image@^0.3.1",
      "npm install goatly@0.3.1 @tanstack/redact@0.3.1",
      "`lmdb is @goatly/no-lmdb 0.3.1`",
    ].join("\n")
    expect(withInstallVersions(text, [{ name: "@goatly/redact", to: "0.4.0" }])).toBe(text)
    expect(withInstallVersions(text, [{ name: "@goatly/no-lmdb", to: "0.4.0" }])).toBe(
      text.replace("no-lmdb@^0.3.1", "no-lmdb@^0.4.0"),
    )
  })

  it("leaves the install instructions of a prerelease as they are: they name the latest release", () => {
    const text = '"gatsby": "npm:goatly@^0.3.1", "lmdb": "npm:@goatly/no-lmdb@^0.3.1"'
    const prerelease = [
      { name: "goatly", to: "0.4.0-beta.0" },
      { name: "@goatly/no-lmdb", to: "0.4.0-beta.0" },
    ]
    expect(withInstallVersions(text, prerelease)).toBe(text)
  })
})

describe("hasInstallInstructions", () => {
  it("is every tracked Markdown file but the changelogs, the changesets and .github", () => {
    expect(hasInstallInstructions("README.md")).toBe(true)
    expect(hasInstallInstructions("packages/goatly-no-lmdb/README.md")).toBe(true)
    expect(hasInstallInstructions("packages/goatly-no-lmdb/CHANGELOG.md")).toBe(false)
    expect(hasInstallInstructions(".changeset/fix-404-page.md")).toBe(false)
    expect(hasInstallInstructions(".github/pull_request_template.md")).toBe(false)
    expect(hasInstallInstructions("packages/goatly-no-lmdb/index.cjs")).toBe(false)
  })
})

// scripts/release-pr.mjs, in a repository of its own: it accepts a release patch whose Markdown
// changes are exactly what withInstallVersions writes (scripts/version.mjs), and nothing else
describe("release-pr.mjs: the install instructions in the release patch", () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

  const readme = [
    "# @goatly/no-lmdb",
    "",
    "```yaml",
    "overrides:",
    '  "gatsby-core-utils>lmdb": "npm:@goatly/no-lmdb@^0.3.1"',
    "```",
    "",
  ].join("\n")

  /** a repository with goatly and @goatly/no-lmdb at 0.3.1, and the release scripts */
  function repository() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-release-pr-"))
    temporary.push(dir)
    const files: Record<string, string> = {
      "packages/goatly/package.json": '{\n  "name": "goatly",\n  "version": "0.3.1"\n}\n',
      "packages/goatly/src/node/bootstrap.ts": 'const GOATLY_VERSION = "0.3.1"\n',
      "packages/goatly/src/node/build/index.ts": 'const GENERATOR = "goatly 0.3.1"\n',
      "packages/goatly-no-lmdb/package.json":
        '{\n  "name": "@goatly/no-lmdb",\n  "version": "0.3.1"\n}\n',
      "packages/goatly-no-lmdb/README.md": readme,
    }
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), text)
    }
    for (const file of ["scripts/release-lib.mjs", "scripts/release-pr.mjs"]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.copyFileSync(path.join(root, file), path.join(dir, file))
    }
    git(dir, "init", "--quiet", "--initial-branch=main")
    // (the files as written, also on Windows)
    git(dir, "config", "core.autocrlf", "false")
    git(dir, "add", "--all")
    const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"]
    git(dir, ...identity, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "base")
    return dir
  }

  /** release-pr.mjs on the release to 0.4.0, with `readmeAfter` as the stub's README */
  function releasePr(readmeAfter: string) {
    const dir = repository()
    const edit = (file: string, from: string, to: string) => {
      const full = path.join(dir, file)
      fs.writeFileSync(full, fs.readFileSync(full, "utf8").replace(from, to))
    }
    edit("packages/goatly/package.json", "0.3.1", "0.4.0")
    edit("packages/goatly-no-lmdb/package.json", "0.3.1", "0.4.0")
    edit("packages/goatly/src/node/bootstrap.ts", "0.3.1", "0.4.0")
    edit("packages/goatly/src/node/build/index.ts", "0.3.1", "0.4.0")
    fs.writeFileSync(path.join(dir, "packages/goatly-no-lmdb/README.md"), readmeAfter)
    const patch = path.join(dir, "..", `${path.basename(dir)}.patch`)
    temporary.push(patch)
    fs.writeFileSync(patch, git(dir, "diff", "--binary"))
    git(dir, "checkout", "--quiet", "--", ".")
    const result = spawnSync(
      process.execPath,
      [
        "scripts/release-pr.mjs",
        patch,
        "--pr-body",
        path.join(dir, "..", `${path.basename(dir)}.md`),
      ],
      { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" } },
    )
    temporary.push(path.join(dir, "..", `${path.basename(dir)}.md`))
    return { status: result.status, output: result.stdout + result.stderr }
  }

  it("accepts the override snippets with the new version", () => {
    const { status, output } = releasePr(readme.replace("^0.3.1", "^0.4.0"))
    expect(output).toContain("The patch only makes a release's changes")
    expect(status).toBe(0)
  })

  it("fails when they keep the old version", () => {
    const { status, output } = releasePr(readme)
    expect(output).toContain(
      "packages/goatly-no-lmdb/README.md: the install instructions don't name the new versions",
    )
    expect(status).toBe(1)
  })

  it("fails when the README changes more than the version", () => {
    const { status, output } = releasePr(
      readme.replace("^0.3.1", "^0.4.0").replace("overrides:", "resolutions:"),
    )
    expect(output).toContain(
      "packages/goatly-no-lmdb/README.md: changes more than the install instructions' versions",
    )
    expect(status).toBe(1)
  })
})
