#!/usr/bin/env node
// Builds the Node-API addon (native/, Rust) with cargo and copies it to
// native/goatly-image.<platform>-<arch>[-<abi>].node, where src/node/native.ts loads it.
//
//   node scripts/build-native.mjs [--debug] [--system-libvips] [--arch <x64|arm64>] [-- <cargo args>]
//
// --arch cross-compiles, on macOS and Windows only, for the other architecture of the same
// system (CI builds darwin-x64 on an arm64 Mac and win32-arm64-msvc on x64 Windows). It adds the
// Rust target with rustup, and needs the libvips package of that architecture installed
// (pnpm install --cpu=current,<arch>, then node, not pnpm run, which would install again without
// it); on Windows, also Visual Studio's C++ build tools for it.
//
// Needs Rust (cargo). It links the libvips of sharp's @img/sharp-libvips-<platform> package (on
// Windows, the libvips-42.dll of @img/sharp-win32-<arch>, which has sharp's own addon next to it)
// when that is installed (an optional dependency of the package on the platforms with a prebuilt
// addon), as the published addons do: the addon then needs nothing else. On Windows, that needs
// Visual Studio's C++ build tools (Rust's MSVC toolchain), and the build patches the libvips
// crate's bindings (scripts/libvips-windows.mjs). With glibc, it then
// builds for glibc 2.28 when cargo-zigbuild is installed (pip install cargo-zigbuild; the
// published addons are built so: see scripts/zig-requirements.txt), and else for the glibc it
// runs on; on macOS, for the oldest macOS sharp's libvips runs on. Otherwise, or with
// --system-libvips, the system's libvips 8.15 or later with its development files (pkg-config finds
// `vips`; with Homebrew, also in the directories of keg-only formulae): apt install libvips-dev,
// brew install vips, or on Windows the libvips-dev build from
// https://github.com/libvips/build-win64-mxe with its lib/ directory in LIB.
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { vendorForWindows } from "./libvips-windows.mjs"
import { binaryName, oldestGlibc, oldestMacos, sharpLibvipsPackage } from "./platform.mjs"

const root = path.join(import.meta.dirname, "..")
const manifest = path.join(root, "native", "Cargo.toml")
const args = process.argv.slice(2)
const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args
const debug = options.includes("--debug")
const extra = args.includes("--") ? args.slice(args.indexOf("--") + 1) : []
const arch = options.includes("--arch") ? options[options.indexOf("--arch") + 1] : process.arch
// the Rust target of a cross-compilation (its own directory under target/)
const crossTarget =
  arch === process.arch
    ? undefined
    : {
        darwin: { x64: "x86_64-apple-darwin", arm64: "aarch64-apple-darwin" },
        win32: { x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" },
      }[process.platform]?.[arch]
if (arch !== process.arch && !crossTarget) {
  console.error(`--arch ${arch}: cross-compiles on macOS and Windows only, to x64 or arm64`)
  process.exit(1)
}
const name = binaryName(process.platform, arch)

const targetDir = process.env.CARGO_TARGET_DIR
  ? path.resolve(process.env.CARGO_TARGET_DIR)
  : path.join(root, "native", "target")

// the directory of the @img/sharp-libvips-<platform> package (@img/sharp-win32-<arch>), or
// undefined
function sharpLibvips() {
  if (options.includes("--system-libvips")) return undefined
  try {
    const pkg = createRequire(path.join(root, "package.json")).resolve(
      `${sharpLibvipsPackage(process.platform, arch)}/package`,
    )
    return path.dirname(pkg)
  } catch {
    return undefined
  }
}
const env = { ...process.env }
delete env.GOATLY_IMAGE_SHARP_LIBVIPS
// a cdylib on musl links the C library dynamically (rustup's musl targets link it statically by
// default, which they can't do for a shared library)
if (name.includes("-musl")) {
  env.RUSTFLAGS = `${env.RUSTFLAGS ?? ""} -C target-feature=-crt-static`.trim()
}
const bundled = sharpLibvips()
// cargo's subcommand and, for glibc 2.28, the target (its own directory under target/)
let build = ["build"]
let target = crossTarget
if (crossTarget) {
  console.log(`Cross-compiling for ${crossTarget}`)
  const rustup = spawnSync("rustup", ["target", "add", crossTarget], { stdio: "inherit" })
  if (rustup.status !== 0) console.log(`rustup could not add ${crossTarget}: cargo may fail`)
}
if (bundled) {
  const { version } = JSON.parse(fs.readFileSync(path.join(bundled, "package.json"), "utf8"))
  const libvips = JSON.parse(fs.readFileSync(path.join(bundled, "versions.json"), "utf8")).vips
  console.log(
    `Linking libvips ${libvips} from ${sharpLibvipsPackage(process.platform, arch)}@${version}`,
  )
  env.GOATLY_IMAGE_SHARP_LIBVIPS = bundled
  if (name.endsWith("-gnu.node")) {
    // zig links against glibc 2.28's symbols, whatever glibc this system has; cargo would take
    // this system's (pthread_create of glibc 2.34, for one), and the addon would then not load on
    // an older one (Debian 11, Ubuntu 20.04, RHEL 8) where sharp's libvips does
    const triple = { x64: "x86_64", arm64: "aarch64" }[process.arch]
    if (triple && spawnSync("cargo-zigbuild", ["--version"], { stdio: "ignore" }).status === 0) {
      build = ["zigbuild"]
      target = `${triple}-unknown-linux-gnu`
      console.log(`Building for glibc ${oldestGlibc} with cargo-zigbuild`)
    } else {
      console.log(
        `cargo-zigbuild isn't installed: building for this system's glibc (it may need a newer one than ${oldestGlibc})`,
      )
    }
  }
  if (process.platform === "darwin" && oldestMacos[arch]) {
    env.MACOSX_DEPLOYMENT_TARGET ??= oldestMacos[arch]
  }
} else {
  console.log("Linking the system's libvips")
  const dirs = homebrewPkgConfigDirs()
  if (dirs.length > 0) {
    env.PKG_CONFIG_PATH = [...dirs, env.PKG_CONFIG_PATH].filter(Boolean).join(path.delimiter)
  }
}

// Homebrew's vips.pc requires formulae that are keg-only (libarchive, mozjpeg…): their .pc files
// aren't in the directories pkg-config searches, and pkgconf then fails on vips as a whole. These
// are the pkg-config directories of the installed formulae vips depends on (none without Homebrew).
function homebrewPkgConfigDirs() {
  if (process.platform !== "darwin") return []
  const brew = (...brewArgs) => spawnSync("brew", brewArgs, { encoding: "utf8" })
  const prefix = brew("--prefix")
  const deps = prefix.status === 0 ? brew("deps", "--installed", "vips") : undefined
  if (deps?.status !== 0) return []
  return deps.stdout
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((formula) => {
      const opt = path.join(prefix.stdout.trim(), "opt", path.basename(formula))
      return [path.join(opt, "lib", "pkgconfig"), path.join(opt, "share", "pkgconfig")]
    })
    .filter((dir) => fs.existsSync(dir))
}

// (any Windows build: the libvips crate doesn't compile for Windows as it is published)
const sources =
  process.platform === "win32" ? vendorForWindows(manifest, path.join(targetDir, "vendor")) : []

const cargo = spawnSync(
  "cargo",
  [
    ...build,
    ...sources,
    "--manifest-path",
    manifest,
    ...(crossTarget ? ["--target", crossTarget] : []),
    ...(target && !crossTarget ? ["--target", `${target}.${oldestGlibc}`] : []),
    ...(debug ? [] : ["--release"]),
    ...extra,
  ],
  { stdio: "inherit", env },
)
if (cargo.error) {
  console.error(`Could not run cargo (${cargo.error.message}). Install Rust: https://rustup.rs`)
  process.exit(1)
}
if (cargo.status !== 0) process.exit(cargo.status ?? 1)

const library =
  {
    win32: "goatly_image.dll",
    darwin: "libgoatly_image.dylib",
  }[process.platform] ?? "libgoatly_image.so"
const built = path.join(
  targetDir,
  ...(target ? [target] : []),
  debug ? "debug" : "release",
  library,
)
const dest = path.join(root, "native", name)
// (a copy, not a rename: cargo keeps its output; a loaded addon can't be overwritten on Windows,
// so the old one is moved out of the way first)
try {
  fs.renameSync(dest, `${dest}.old`)
  fs.rmSync(`${dest}.old`, { force: true })
} catch {}
fs.copyFileSync(built, dest)
console.log(`Built ${path.relative(process.cwd(), dest)}`)
