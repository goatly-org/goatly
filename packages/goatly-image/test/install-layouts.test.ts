import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { binaryName, PREBUILT } from "../src/node/native"
import { sharpLibvipsPackage } from "../scripts/platform.mjs"

/**
 * The prebuilt addon finds sharp's libvips where package managers put it, by the search paths it is
 * linked with, or on Windows looks in itself (native/build.rs): a copy of the addon in each layout,
 * with the libvips package linked where that layout has it, loads in a process of its own (and on
 * Windows loads libvips: info() is its first call into it). Runs where the addon of this
 * platform is built against sharp's libvips (scripts/build-native.mjs), as the published ones are.
 */
const root = path.resolve(import.meta.dirname, "..")
const addon = path.join(root, "native", binaryName())
const libvips = (() => {
  try {
    const pkg = createRequire(path.join(root, "package.json")).resolve(
      `${sharpLibvipsPackage()}/package`,
    )
    return fs.realpathSync(path.dirname(pkg))
  } catch {
    return undefined
  }
})()
const linksSharpLibvips =
  PREBUILT.includes(binaryName()) &&
  !!libvips &&
  fs.existsSync(addon) &&
  /libvips-cpp\.|libvips-42\.dll/.test(fs.readFileSync(addon).toString("latin1"))

const image = "node_modules/@goatly/image"
const vips = `node_modules/${sharpLibvipsPackage()}`
// where the package is, and where its libvips package is, in the site's directory
const layouts: [name: string, pkg: string, lib: string][] = [
  ["hoisted (npm, Yarn, Bun)", image, vips],
  ["nested in @goatly/image (npm)", image, `${image}/${vips}`],
  [
    "pnpm's store",
    `node_modules/.pnpm/@goatly+image@1.0.0/${image}`,
    `node_modules/.pnpm/@goatly+image@1.0.0/${vips}`,
  ],
  ["nested in a package, libvips hoisted (npm)", `node_modules/foo/${image}`, vips],
  ["nested in a scoped package, libvips hoisted (npm)", `node_modules/@foo/bar/${image}`, vips],
  ["in a workspace, libvips hoisted (npm workspaces)", `site/${image}`, vips],
  ["in a nested workspace, libvips hoisted (npm workspaces)", `packages/site/${image}`, vips],
]

/** loads the addon at `file` in a new process: libvips' version, or the error */
function load(file: string): { version?: string; error?: string } {
  const result = spawnSync(
    process.execPath,
    ["-e", "process.stdout.write(require(process.argv[1]).info().vips)", file],
    { encoding: "utf8" },
  )
  return result.status === 0 ? { version: result.stdout } : { error: result.stderr }
}

describe.skipIf(!linksSharpLibvips)("the prebuilt addon in package managers' layouts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-image-layouts-"))
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  let site = 0

  /** a site's directory with the addon at `pkg`/native and the libvips package at `lib` */
  function install(pkg: string, lib?: string): string {
    const siteDir = path.join(dir, `site-${++site}`)
    const native = path.join(siteDir, pkg, "native")
    fs.mkdirSync(native, { recursive: true })
    fs.copyFileSync(addon, path.join(native, binaryName()))
    if (lib) {
      fs.mkdirSync(path.dirname(path.join(siteDir, lib)), { recursive: true })
      // (a junction on Windows: no rights needed)
      fs.symlinkSync(
        libvips!,
        path.join(siteDir, lib),
        process.platform === "win32" ? "junction" : "dir",
      )
    }
    return path.join(native, binaryName())
  }

  it.each(layouts)("%s", (_, pkg, lib) => {
    const { version, error } = load(install(pkg, lib))
    expect(error).toBeUndefined()
    expect(version).toMatch(/^\d+\.\d+\.\d+/)
  })

  it("doesn't load without the libvips package (it isn't the system's)", () => {
    expect(load(install(image)).error).toMatch(/libvips-cpp|libvips-42\.dll/)
  })
})
