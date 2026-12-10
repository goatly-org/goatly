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

export function binaryName(platform = process.platform, arch = process.arch) {
  const abi = platform === "linux" ? `-${linuxLibc()}` : platform === "win32" ? "-msvc" : ""
  return `goatly-image.${platform}-${arch}${abi}.node`
}

/**
 * The addons the package is published with: the Publish workflow builds them (and CI tests them)
 * on these platforms; src/node/native.ts has a copy of the list, for its error message
 */
export const prebuilt = [
  "goatly-image.linux-x64-gnu.node",
  "goatly-image.linux-arm64-gnu.node",
  "goatly-image.darwin-arm64.node",
]
