#!/usr/bin/env node
// Checks the prebuilt addons the package is published with (`prebuilt` in scripts/platform.mjs),
// in the Publish workflow and in CI. Not published with the package.
//
//   node scripts/prebuilt.mjs smoke <file name>   after scripts/build-native.mjs, on the platform
//                                                 the addon is for: it is the one named, it loads
//                                                 libvips from sharp's @img/sharp-libvips-<platform>
//                                                 package (not the system's), and resizes an image
//   node scripts/prebuilt.mjs verify              before packing: native/ holds exactly the
//                                                 prebuilt addons, each built for its platform, and
//                                                 each platform's libvips package is an optional
//                                                 dependency at an exact version
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { binaryName, prebuilt } from "./platform.mjs"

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

// what the file's header says it is built for: "linux-x64", "linux-arm64", "darwin-arm64" or null
function builtFor(file) {
  const header = Buffer.alloc(20)
  const fd = fs.openSync(file, "r")
  try {
    fs.readSync(fd, header, 0, header.length, 0)
  } finally {
    fs.closeSync(fd)
  }
  // ELF, 64-bit, little endian, a shared object (ET_DYN)
  if (header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2 && header[5] === 1) {
    if (header.readUInt16LE(16) !== 3) return null
    return { 0x3e: "linux-x64", 0xb7: "linux-arm64" }[header.readUInt16LE(18)] ?? null
  }
  // Mach-O 64-bit, arm64, a dynamic library or a bundle
  if (header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === 0x0100000c) {
    return [6, 8].includes(header.readUInt32LE(12)) ? "darwin-arm64" : null
  }
  return null
}

// "goatly-image.linux-x64-gnu.node" -> "linux-x64"
const platformOf = (name) => /^goatly-image\.([a-z0-9]+-[a-z0-9]+)/.exec(name)?.[1]

// "goatly-image.linux-x64-gnu.node" -> "@img/sharp-libvips-linux-x64" (scripts/platform.mjs)
function libvipsPackageOf(name) {
  const [, platform, arch, abi] =
    /^goatly-image\.([a-z0-9]+)-([a-z0-9]+)(?:-([a-z]+))?\.node$/.exec(name)
  return `@img/sharp-libvips-${platform === "linux" && abi === "musl" ? "linuxmusl" : platform}-${arch}`
}

function checkHeader(name) {
  const file = path.join(nativeDir, name)
  if (!fs.existsSync(file)) fail(`${name}: not in ${nativeDir}`)
  const actual = builtFor(file)
  if (actual !== platformOf(name)) {
    fail(`${name}: built for ${actual ?? "an unknown platform"}, not ${platformOf(name)}`)
  }
  return file
}

async function smoke(name) {
  if (!prebuilt.includes(name)) fail(`${name}: not a prebuilt addon (${prebuilt.join(", ")})`)
  if (binaryName() !== name) fail(`${name}: this machine builds ${binaryName()}`)
  const native = createRequire(import.meta.url)(checkHeader(name))
  // the libraries the process has loaded: libvips from the package, no other libvips
  const loaded = process.report.getReport().sharedObjects
  const bundled = loaded.find((f) =>
    /[\\/]@img[\\/]sharp-libvips-[^\\/]+[\\/]lib[\\/]libvips-cpp\./.test(f),
  )
  if (!bundled) fail(`${name}: loaded no libvips-cpp from an @img/sharp-libvips-* package`)
  const system = loaded.filter((f) => /libvips\.so\.42|libvips\.42\.dylib/.test(f))
  if (system.length > 0) fail(`${name}: also loaded the system's libvips: ${system.join(", ")}`)
  const info = native.info()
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
    `${name}: loads libvips ${info.vips} from ${bundled} (writes ${info.formats.join(", ")}), resizes`,
  )
}

function verify() {
  const { optionalDependencies = {} } = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  )
  const versions = new Set()
  for (const name of prebuilt) {
    const pkg = libvipsPackageOf(name)
    const version = optionalDependencies[pkg]
    // the addon needs the library of that exact version (its file name has libvips' version)
    if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
      fail(`package.json: optionalDependencies needs "${pkg}" at an exact version, for ${name}`)
    }
    versions.add(version)
  }
  if (versions.size > 1) fail(`package.json: the @img/sharp-libvips-* versions differ`)
  const found = fs.readdirSync(nativeDir).filter((f) => f.endsWith(".node"))
  const extra = found.filter((f) => !prebuilt.includes(f))
  if (extra.length > 0) fail(`not prebuilt addons, in ${nativeDir}: ${extra.join(", ")}`)
  for (const name of prebuilt) {
    checkHeader(name)
    console.log(
      `${name}: ${platformOf(name)}, ${fs.statSync(path.join(nativeDir, name)).size} bytes`,
    )
  }
}

const [command, arg] = process.argv.slice(2)
if (command === "smoke" && arg) await smoke(arg)
else if (command === "verify") verify()
else fail("usage: node scripts/prebuilt.mjs smoke <file name> | verify")
