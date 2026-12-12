// The file name of the addon for this platform, shared by scripts/build-native.mjs and
// src/node/native.ts (which has its own copy, as it is compiled into dist/).
import fs from "node:fs"

/** glibc or musl, on Linux */
function linuxLibc() {
  try {
    const header = process.report?.getReport?.()?.header
    if (header && typeof header === "object") return header.glibcVersionRuntime ? "gnu" : "musl"
  } catch {}
  try {
    return fs.readFileSync("/usr/bin/ldd", "utf8").includes("musl") ? "musl" : "gnu"
  } catch {
    return "gnu"
  }
}

/**
 * sharp's prebuilt libvips for a platform: @img/sharp-libvips-linux-x64, -linuxmusl-arm64,
 * -darwin-arm64…; on Windows, sharp's own package of the platform, @img/sharp-win32-x64 or -arm64,
 * which has libvips-42.dll (sharp's @img/sharp-libvips-win32-* packages say no platform in their
 * package.json: package managers would install them everywhere)
 */
export function sharpLibvipsPackage(platform = process.platform, arch = process.arch) {
  if (platform === "win32") return `@img/sharp-win32-${arch}`
  const os = platform === "linux" && linuxLibc() === "musl" ? "linuxmusl" : platform
  return `@img/sharp-libvips-${os}-${arch}`
}

export function binaryName(platform = process.platform, arch = process.arch) {
  const abi = platform === "linux" ? `-${linuxLibc()}` : platform === "win32" ? "-msvc" : ""
  return `goatly-image.${platform}-${arch}${abi}.node`
}

/**
 * The addons the package is published with: the Publish workflow builds them (and CI tests them)
 * on these platforms; src/node/native.ts has a copy of the list, for its error message
 */
/**
 * The oldest systems the prebuilt addons run on, those of the libvips they link (sharp's): glibc
 * 2.28 (the oldest that Node 22's own Linux builds run on; scripts/build-native.mjs builds the
 * glibc addons with cargo-zigbuild for it) and macOS 11 (arm64) and 10.15 (x64). musl addons need
 * no version: their libvips asks for musl 1.2.5, which their build in Alpine has.
 */
export const oldestGlibc = "2.28"
export const oldestMacos = { arm64: "11.0", x64: "10.15" }

export const prebuilt = [
  "goatly-image.linux-x64-gnu.node",
  "goatly-image.linux-arm64-gnu.node",
  "goatly-image.linux-x64-musl.node",
  "goatly-image.linux-arm64-musl.node",
  "goatly-image.darwin-arm64.node",
  "goatly-image.darwin-x64.node",
  "goatly-image.win32-x64-msvc.node",
  "goatly-image.win32-arm64-msvc.node",
]
