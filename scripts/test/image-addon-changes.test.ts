import fs from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"
import { addonChanges, lockedAddonDependencies } from "../image-addon-changes.mjs"

const root = path.resolve(import.meta.dirname, "../..")
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8")

/** Whether the change of `file` from its text in the repository to edit(text) affects the addon. */
const affects = (file: string, edit: (text: string) => string) => {
  const text = read(file)
  const edited = edit(text)
  expect(edited).not.toBe(text)
  return addonChanges([file], { before: () => text, after: () => edited }).length > 0
}
const editJson = (edit: (manifest: any) => void) => (text: string) => {
  const manifest = JSON.parse(text)
  edit(manifest)
  return JSON.stringify(manifest)
}

it("finds the addon's dependencies in the lockfile", () => {
  const locked = lockedAddonDependencies(read("pnpm-lock.yaml"))
  const { dependencies, optionalDependencies } = JSON.parse(
    read("packages/goatly-image/package.json"),
  )
  for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) {
    expect(locked).toContain(name)
  }
  // each libvips with its checksum
  for (const [name, version] of Object.entries(optionalDependencies)) {
    expect(locked).toMatch(
      new RegExp(`'${name}@${version}':\\n +resolution: \\{integrity: sha512-`),
    )
  }
  expect(locked).not.toContain("vite")
  expect(() => lockedAddonDependencies("lockfileVersion: '99.0'\n")).toThrow("Cannot find")
})

it("a lockfile change affects the addon only through its own dependencies", () => {
  const lockfile = "pnpm-lock.yaml"
  expect(affects(lockfile, (text) => text.replaceAll("vite@", "vite@9"))).toBe(false)
  expect(
    affects(lockfile, (text) =>
      text.replace(
        /(?<=^ {2}packages\/goatly-image:\n {4}dependencies:\n {6}magic-string:\n {8}specifier: ).*/m,
        "^9.0.0",
      ),
    ),
  ).toBe(true)
  expect(
    affects(lockfile, (text) =>
      text.replace(
        /(?<='@img\/sharp-libvips-linux-x64@[^']+':\n {4}resolution: \{integrity: )/,
        "x",
      ),
    ),
  ).toBe(true)
})

it("of the package.json files and pnpm-workspace.yaml, only the parts that the addon uses count", () => {
  const image = "packages/goatly-image/package.json"
  expect(
    affects(
      image,
      editJson((m) => (m.devDependencies.vite = "^9.0.0")),
    ),
  ).toBe(false)
  expect(
    affects(
      image,
      editJson((m) => (m.dependencies["magic-string"] = "^1.0.0")),
    ),
  ).toBe(true)
  expect(
    affects(
      image,
      editJson((m) => (m.scripts["build:native"] = "true")),
    ),
  ).toBe(true)
  expect(
    affects(
      "package.json",
      editJson((m) => (m.devDependencies.knip = "^9.0.0")),
    ),
  ).toBe(false)
  expect(
    affects(
      "package.json",
      editJson((m) => (m.packageManager = "pnpm@99.0.0")),
    ),
  ).toBe(true)
  const workspace = "pnpm-workspace.yaml"
  expect(affects(workspace, (text) => text.replace("overrides:", "overrides:\n  a: 1"))).toBe(false)
  expect(affects(workspace, (text) => text.replace("libc: [current]", "libc: [musl]"))).toBe(true)
})

it("knows the files that the addon is built and tested from", () => {
  const files = {
    "packages/goatly-image/native/src/pipeline.rs": true,
    "packages/goatly-image/src/node/sharp.ts": true,
    "packages/goatly-image/test/native.test.ts": true,
    "packages/goatly-image/test/fixtures/remark/package.json": false,
    "packages/goatly-image/README.md": false,
    "packages/goatly-image/bench/bench.mjs": false,
    "examples/gallery-libvips/gatsby-config.mjs": true,
    "examples/gallery-libvips/package.json": false,
    "packages/goatly/src/node/cache.ts": false,
    ".github/workflows/ci.yml": true,
    ".github/workflows/pages.yml": false,
    "scripts/affected-tests.mjs": false,
  }
  const unused = () => {
    throw new Error("reads no file")
  }
  expect(addonChanges(Object.keys(files), { before: unused, after: unused })).toEqual(
    Object.entries(files).flatMap(([file, affected]) => (affected ? [file] : [])),
  )
  // a deleted (or new) file of which only a part counts
  expect(addonChanges(["package.json"], { before: () => "{}", after: () => undefined })).toEqual([
    "package.json",
  ])
})
