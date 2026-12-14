#!/usr/bin/env node
// Checks the prebuilt addons the package is published with (`prebuilt` in scripts/platform.mjs),
// in the Publish workflow and in CI. Not published with the package.
//
//   node scripts/prebuilt.mjs smoke <file name>   after scripts/build-native.mjs, on the platform
//                                                 the addon is for: it is the one named, it loads
//                                                 libvips from sharp's @img/sharp-libvips-<platform>
//                                                 package (not the system's), and resizes an image
//                                                 (and the checks of verify for this addon)
//   node scripts/prebuilt.mjs check <file name>   after build-native.mjs --arch, which cross-compiles
//                                                 an addon this machine can't load: the checks of
//                                                 verify for this addon only
//   node scripts/prebuilt.mjs verify              before packing: native/ holds exactly the
//                                                 prebuilt addons, each built for its platform and
//                                                 the oldest glibc or macOS its libvips runs on, and
//                                                 each platform's libvips package (on Windows,
//                                                 sharp's @img/sharp-win32-<arch>) is an optional
//                                                 dependency at an exact version
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { binaryName, oldestGlibc, oldestMacos, prebuilt } from "./platform.mjs"

const root = path.join(import.meta.dirname, "..")
const nativeDir = path.join(root, "native")
const photo = path.join(
  root,
  "..",
  "..",
  "examples",
  "gallery-libvips",
  "content",
  "photos",
  "dawn.jpg",
)

function fail(message) {
  console.error(message)
  process.exit(1)
}

// the sections of an ELF64 little-endian file
function elfSections(data) {
  const shoff = Number(data.readBigUInt64LE(0x28))
  const shentsize = data.readUInt16LE(0x3a)
  const shnum = data.readUInt16LE(0x3c)
  return Array.from({ length: shnum }, (_, i) => {
    const at = shoff + i * shentsize
    return {
      type: data.readUInt32LE(at + 4),
      offset: Number(data.readBigUInt64LE(at + 0x18)),
      size: Number(data.readBigUInt64LE(at + 0x20)),
      link: data.readUInt32LE(at + 0x28),
    }
  })
}

const cString = (data, start) => data.toString("latin1", start, data.indexOf(0, start))

// the shared libraries an ELF64 little-endian file needs (DT_NEEDED in its dynamic section)
function elfNeeded(data) {
  const sections = elfSections(data)
  const needed = []
  for (const dynamic of sections.filter((s) => s.type === 6)) {
    // SHT_DYNAMIC
    const strings = sections[dynamic.link]
    for (let at = dynamic.offset; at + 16 <= dynamic.offset + dynamic.size; at += 16) {
      const tag = data.readBigInt64LE(at)
      if (tag === 0n) break // DT_NULL
      if (tag !== 1n) continue // DT_NEEDED
      needed.push(cString(data, strings.offset + Number(data.readBigUInt64LE(at + 8))))
    }
  }
  return needed
}

// the symbol versions an ELF64 little-endian file needs from its libraries (GLIBC_2.28…), from its
// version needs (SHT_GNU_verneed: Elf64_Verneed entries, each with its Elf64_Vernaux entries)
function elfVersionsNeeded(data) {
  const sections = elfSections(data)
  const versions = []
  for (const verneed of sections.filter((s) => s.type === 0x6ffffffe)) {
    const strings = sections[verneed.link]
    for (let at = verneed.offset, next = 1; next; at += next) {
      const count = data.readUInt16LE(at + 2)
      for (let aux = at + data.readUInt32LE(at + 8), i = 0; i < count; i++) {
        versions.push(cString(data, strings.offset + data.readUInt32LE(aux + 8)))
        aux += data.readUInt32LE(aux + 12)
      }
      next = data.readUInt32LE(at + 12)
    }
  }
  return versions
}

// the oldest macOS a Mach-O 64-bit file runs on ("11.0"), from LC_BUILD_VERSION or
// LC_VERSION_MIN_MACOSX
function machoMinimumMacos(data) {
  let at = 32
  for (let i = 0; i < data.readUInt32LE(16); i++) {
    const cmd = data.readUInt32LE(at)
    const version =
      cmd === 0x32 ? data.readUInt32LE(at + 12) : cmd === 0x24 ? data.readUInt32LE(at + 8) : null
    if (version !== null) return `${version >>> 16}.${(version >> 8) & 0xff}`
    at += data.readUInt32LE(at + 4)
  }
  return null
}

// "2.34" > "2.28"
const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number))
  return x[0] !== y[0] ? x[0] > y[0] : (x[1] ?? 0) > (y[1] ?? 0)
}

// what the file says it is built for: "linux-x64-gnu", "linux-arm64-musl", "darwin-x64"… or null
function builtFor(file) {
  const data = fs.readFileSync(file)
  // ELF, 64-bit, little endian, a shared object (ET_DYN); glibc or musl by the C library it needs:
  // glibc's libc.so.6, or musl's (libc.musl-<arch>.so.1 on Alpine, or libc.so, which musl's
  // dynamic linker takes as itself and glibc never names)
  if (data.readUInt32BE(0) === 0x7f454c46 && data[4] === 2 && data[5] === 1) {
    if (data.readUInt16LE(16) !== 3) return null
    const arch = { 0x3e: "x64", 0xb7: "arm64" }[data.readUInt16LE(18)]
    const needed = elfNeeded(data)
    const glibc = needed.includes("libc.so.6")
    const musl = needed.some((n) => n === "libc.so" || /^(libc\.musl|ld-musl)-/.test(n))
    if (!arch || glibc === musl) {
      console.error(`${file}: ELF, machine ${data.readUInt16LE(18)}, needs ${needed.join(", ")}`)
      return null
    }
    return `linux-${arch}-${musl ? "musl" : "gnu"}`
  }
  // Mach-O 64-bit, arm64 or x86-64, a dynamic library or a bundle
  if (data.readUInt32LE(0) === 0xfeedfacf && [6, 8].includes(data.readUInt32LE(12))) {
    const arch = { 0x0100000c: "arm64", 0x01000007: "x64" }[data.readUInt32LE(4)]
    return arch ? `darwin-${arch}` : null
  }
  // PE (Windows), x64 or arm64, a DLL (IMAGE_FILE_DLL): built with MSVC, Rust's toolchain there
  if (data.toString("latin1", 0, 2) === "MZ") {
    const pe = data.readUInt32LE(0x3c)
    if (data.toString("latin1", pe, pe + 4) !== "PE\0\0") return null
    const arch = { 0x8664: "x64", 0xaa64: "arm64" }[data.readUInt16LE(pe + 4)]
    const dll = (data.readUInt16LE(pe + 22) & 0x2000) !== 0
    return arch && dll ? `win32-${arch}-msvc` : null
  }
  return null
}

// "goatly-image.linux-x64-gnu.node" -> "linux-x64-gnu"
const platformOf = (name) => /^goatly-image\.(.+)\.node$/.exec(name)?.[1]

// "goatly-image.linux-x64-gnu.node" -> "@img/sharp-libvips-linux-x64" (scripts/platform.mjs)
// (on Windows, sharp's own package, which has libvips-42.dll)
function libvipsPackageOf(name) {
  const [, platform, arch, abi] =
    /^goatly-image\.([a-z0-9]+)-([a-z0-9]+)(?:-([a-z]+))?\.node$/.exec(name)
  if (platform === "win32") return `@img/sharp-win32-${arch}`
  return `@img/sharp-libvips-${platform === "linux" && abi === "musl" ? "linuxmusl" : platform}-${arch}`
}

// checks that the addon `name` in native/ is built for its platform, and for the oldest systems
// its libvips runs on (scripts/platform.mjs); returns its file and what it runs on
function checkHeader(name) {
  const file = path.join(nativeDir, name)
  if (!fs.existsSync(file)) fail(`${name}: not in ${nativeDir}`)
  const actual = builtFor(file)
  if (actual !== platformOf(name)) {
    fail(`${name}: built for ${actual ?? "an unknown platform"}, not ${platformOf(name)}`)
  }
  const data = fs.readFileSync(file)
  let runsOn = "musl"
  if (actual.startsWith("win32-")) {
    // (it loads the DLL itself, with delay loading: native/build.rs)
    if (!data.includes("libvips-42.dll")) fail(`${name}: doesn't link libvips-42.dll`)
    return { file, runsOn: "Windows" }
  }
  if (actual.endsWith("-gnu")) {
    const glibc = elfVersionsNeeded(data)
      .filter((v) => v.startsWith("GLIBC_2."))
      .map((v) => v.slice("GLIBC_".length))
      .reduce((a, b) => (newer(b, a) ? b : a), "2.0")
    if (newer(glibc, oldestGlibc)) {
      fail(
        `${name}: needs glibc ${glibc}, not ${oldestGlibc} as its libvips (build it with cargo-zigbuild installed)`,
      )
    }
    runsOn = `glibc ${glibc}`
  } else if (actual.startsWith("darwin-")) {
    const oldest = oldestMacos[actual.slice("darwin-".length)]
    const minimum = machoMinimumMacos(data)
    if (!minimum || newer(minimum, oldest)) {
      fail(`${name}: needs macOS ${minimum ?? "(unknown)"}, not ${oldest} as its libvips`)
    }
    runsOn = `macOS ${minimum}`
  }
  return { file, runsOn }
}

// a cross-compiled addon (build-native.mjs --arch), which this machine can't load: only what its
// file says it is built for, and the oldest glibc or macOS it needs
function check(name) {
  if (!prebuilt.includes(name)) fail(`${name}: not a prebuilt addon (${prebuilt.join(", ")})`)
  const { file, runsOn } = checkHeader(name)
  console.log(
    `${name} (${Math.round(fs.statSync(file).size / 1024)} KiB): ${runsOn} (not loaded: built for another architecture)`,
  )
}

async function smoke(name) {
  if (!prebuilt.includes(name)) fail(`${name}: not a prebuilt addon (${prebuilt.join(", ")})`)
  if (binaryName() !== name) fail(`${name}: this machine builds ${binaryName()}`)
  const { file, runsOn } = checkHeader(name)
  const native = createRequire(import.meta.url)(file)
  // (on Windows, the addon loads libvips on its first call into it)
  const info = native.info()
  // the libraries the process has loaded: libvips from the package, no other libvips
  const loaded = process.report.getReport().sharedObjects
  const fromPackage = (f) =>
    /[\\/]@img[\\/]sharp-libvips-[^\\/]+[\\/]lib[\\/]libvips-cpp\./.test(f) ||
    /[\\/]@img[\\/]sharp-win32-[^\\/]+[\\/]lib[\\/]libvips-42\.dll$/i.test(f)
  const bundled = loaded.find(fromPackage)
  if (!bundled) fail(`${name}: loaded no libvips from an @img/sharp-libvips-* or -win32-* package`)
  const system = loaded.filter(
    (f) => /libvips\.so\.42|libvips\.42\.dylib|libvips-42\.dll$/i.test(f) && !fromPackage(f),
  )
  if (system.length > 0) fail(`${name}: also loaded another libvips: ${system.join(", ")}`)
  const [major, minor] = info.vips.split(".").map(Number)
  if (!(major > 8 || (major === 8 && minor >= 15))) fail(`libvips ${info.vips}: 8.15 or later`)
  for (const format of ["jpg", "png", "webp"]) {
    if (!info.formats.includes(format)) fail(`libvips ${info.vips} can't write ${format}`)
  }
  const [out] = await native.processImage(photo, [{ format: "webp", width: 64 }], {
    failOn: "warning",
  })
  if (out?.width !== 64 || out.data?.subarray(0, 4).toString("latin1") !== "RIFF") {
    fail(`resizing ${photo} to a 64 px WebP gave ${JSON.stringify({ ...out, data: undefined })}`)
  }
  console.log(
    `${name} (${Math.round(fs.statSync(file).size / 1024)} KiB): ${runsOn}, loads libvips ${info.vips} from ${bundled} (writes ${info.formats.join(", ")}), resizes`,
  )
}

function verify() {
  const { optionalDependencies = {} } = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  )
  // the libvips packages' versions, and sharp's Windows packages' versions
  const versions = { libvips: new Set(), win32: new Set() }
  for (const name of prebuilt) {
    const pkg = libvipsPackageOf(name)
    const version = optionalDependencies[pkg]
    // the addon needs the library of that exact version (its file name has libvips' version)
    if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
      fail(`package.json: optionalDependencies needs "${pkg}" at an exact version, for ${name}`)
    }
    versions[pkg.startsWith("@img/sharp-win32-") ? "win32" : "libvips"].add(version)
  }
  if (versions.libvips.size > 1) fail(`package.json: the @img/sharp-libvips-* versions differ`)
  if (versions.win32.size > 1) fail(`package.json: the @img/sharp-win32-* versions differ`)
  const found = fs.readdirSync(nativeDir).filter((f) => f.endsWith(".node"))
  const extra = found.filter((f) => !prebuilt.includes(f))
  if (extra.length > 0) fail(`not prebuilt addons, in ${nativeDir}: ${extra.join(", ")}`)
  for (const name of prebuilt) {
    const { file, runsOn } = checkHeader(name)
    console.log(`${name}: ${platformOf(name)}, ${runsOn}, ${fs.statSync(file).size} bytes`)
  }
}

const [command, arg] = process.argv.slice(2)
if (command === "smoke" && arg) await smoke(arg)
else if (command === "check" && arg) check(arg)
else if (command === "verify") verify()
else fail("usage: node scripts/prebuilt.mjs smoke <file name> | check <file name> | verify")
