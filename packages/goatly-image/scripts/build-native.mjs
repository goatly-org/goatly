#!/usr/bin/env node
// Builds the Node-API addon (native/, Rust) with cargo and copies it to
// native/goatly-image.<platform>-<arch>[-<abi>].node, where src/node/native.ts loads it.
//
//   node scripts/build-native.mjs [--debug] [-- <cargo args>]
//
// Needs Rust (cargo) and libvips 8.15 or later with its development files (pkg-config finds
// `vips`): apt install libvips-dev, brew install vips, or on Windows the libvips-dev build from
// https://github.com/libvips/build-win64-mxe with its lib/ directory in LIB.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { binaryName } from "./platform.mjs"

const root = path.join(import.meta.dirname, "..")
const manifest = path.join(root, "native", "Cargo.toml")
const args = process.argv.slice(2)
const debug = args.includes("--debug")
const extra = args.includes("--") ? args.slice(args.indexOf("--") + 1) : []

const cargo = spawnSync(
  "cargo",
  ["build", "--manifest-path", manifest, ...(debug ? [] : ["--release"]), ...extra],
  { stdio: "inherit" },
)
if (cargo.error) {
  console.error(`Could not run cargo (${cargo.error.message}). Install Rust: https://rustup.rs`)
  process.exit(1)
}
if (cargo.status !== 0) process.exit(cargo.status ?? 1)

const targetDir = process.env.CARGO_TARGET_DIR
  ? path.resolve(process.env.CARGO_TARGET_DIR)
  : path.join(root, "native", "target")
const library =
  {
    win32: "goatly_image.dll",
    darwin: "libgoatly_image.dylib",
  }[process.platform] ?? "libgoatly_image.so"
const built = path.join(targetDir, debug ? "debug" : "release", library)
const dest = path.join(root, "native", binaryName())
// (a copy, not a rename: cargo keeps its output; a loaded addon can't be overwritten on Windows,
// so the old one is moved out of the way first)
try {
  fs.renameSync(dest, `${dest}.old`)
  fs.rmSync(`${dest}.old`, { force: true })
} catch {}
fs.copyFileSync(built, dest)
console.log(`Built ${path.relative(process.cwd(), dest)}`)
