import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** One output of an image: see `Operation` in native/src/lib.rs */
export interface NativeOperation {
  /** where to write it; without, `data` holds it */
  outputPath?: string
  width?: number
  height?: number
  fit?: "cover" | "contain" | "fill" | "inside" | "outside"
  /** a compass direction (north, southeast, centre…), or entropy / attention */
  position?: string
  /** [r, g, b, alpha 0–1] */
  background?: [number, number, number, number]
  format: "jpg" | "png" | "webp" | "avif" | "tif" | "gif"
  quality?: number
  jpegProgressive?: boolean
  pngCompressionLevel?: number
  /** quantized to a palette (as sharp does when a PNG quality is set) */
  pngPalette?: boolean
  avifLossless?: boolean
  avifEffort?: number
  grayscale?: boolean
  rotate?: number
  trim?: number
  duotone?: {
    highlight: [number, number, number]
    shadow: [number, number, number]
    opacity?: number
  }
}

export interface NativeOptions {
  failOn?: "none" | "truncated" | "error" | "warning"
  stripMetadata?: boolean
  mozjpeg?: boolean
}

export interface NativeOutput {
  width: number
  height: number
  format: string
  size: number
  data?: Buffer
}

export interface NativeMetadata {
  /** upright (EXIF orientation applied) */
  width: number
  height: number
  /** jpeg, png, webp, avif, tiff, gif, … */
  format: string
  orientation: number
  hasAlpha: boolean
  density?: number
  pages: number
  /** #rrggbb, with the `dominantColor` option */
  dominantColor?: string
  /** with the `opaque` option: no alpha channel, or all of it at its maximum */
  opaque?: boolean
}

export interface NativeBinding {
  processImage(
    input: string,
    operations: NativeOperation[],
    options?: NativeOptions,
  ): Promise<NativeOutput[]>
  metadata(
    input: string,
    options?: Pick<NativeOptions, "failOn"> & {
      /** also the dominant colour (like sharp's `stats().dominant`): decodes the image */
      dominantColor?: boolean
      /** also whether every pixel is opaque (like sharp's `stats().isOpaque`): decodes the image */
      opaque?: boolean
    },
  ): Promise<NativeMetadata>
  info(): {
    vips: string
    formats: string[]
    threads: number
    /**
     * the size in bytes from which glibc's malloc maps a block of its own, as the addon set it for
     * the process (`GOATLY_IMAGE_MMAP_THRESHOLD`); 0 when it didn't: not glibc on a 64-bit system,
     * `GOATLY_IMAGE_MMAP_THRESHOLD=0`, or the user's own malloc settings
     */
    mmapThreshold: number
  }
}

function linuxLibc(): "gnu" | "musl" {
  try {
    const header = (process.report?.getReport?.() as { header?: Record<string, unknown> })?.header
    if (header && typeof header === "object") return header.glibcVersionRuntime ? "gnu" : "musl"
  } catch {}
  try {
    return fs.readFileSync("/usr/bin/ldd", "utf8").includes("musl") ? "musl" : "gnu"
  } catch {
    return "gnu"
  }
}

/** the file name scripts/build-native.mjs gives the addon (see scripts/platform.mjs) */
export function binaryName(platform = process.platform, arch = process.arch): string {
  const abi = platform === "linux" ? `-${linuxLibc()}` : platform === "win32" ? "-msvc" : ""
  return `goatly-image.${platform}-${arch}${abi}.node`
}

/** the addons the package is published with (a copy of `prebuilt` in scripts/platform.mjs) */
export const PREBUILT = [
  "goatly-image.linux-x64-gnu.node",
  "goatly-image.linux-arm64-gnu.node",
  "goatly-image.linux-x64-musl.node",
  "goatly-image.linux-arm64-musl.node",
  "goatly-image.darwin-arm64.node",
  "goatly-image.darwin-x64.node",
  "goatly-image.win32-x64-msvc.node",
  "goatly-image.win32-arm64-msvc.node",
]

/** sharp's prebuilt libvips for this platform (see scripts/platform.mjs) */
function sharpLibvipsPackage(): string {
  if (process.platform === "win32") return `@img/sharp-win32-${process.arch}`
  const os = process.platform === "linux" && linuxLibc() === "musl" ? "linuxmusl" : process.platform
  return `@img/sharp-libvips-${os}-${process.arch}`
}

/** the package's native/ directory (from dist/node/ or src/node/) */
const NATIVE_DIR = fileURLToPath(new URL("../../native", import.meta.url))

/** the package and the version of sharp's libvips that the prebuilt addon of this platform links */
function bundledLibvips(): string {
  const name = sharpLibvipsPackage()
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(NATIVE_DIR, "..", "package.json"), "utf8"),
    )
    const version = manifest.optionalDependencies?.[name]
    return version ? `${name}@${version}` : name
  } catch {
    return name
  }
}

let binding: NativeBinding | undefined
let loadError: Error | undefined

/**
 * The addon: `GOATLY_IMAGE_NATIVE` (a path to a `.node` file), else the one built for this
 * platform in native/. Throws a message that says how to get one.
 */
export function loadNative(): NativeBinding {
  if (binding) return binding
  if (loadError) throw loadError
  const file = process.env.GOATLY_IMAGE_NATIVE
    ? path.resolve(process.env.GOATLY_IMAGE_NATIVE)
    : path.join(NATIVE_DIR, binaryName())
  try {
    const loaded = createRequire(import.meta.url)(file) as NativeBinding
    // On Windows, the prebuilt addon loads libvips-42.dll itself, on its first call into libvips
    // (Windows has no rpath; native/src/vips.rs): this call does, so that a missing DLL fails here
    if (process.platform === "win32") loaded.info()
    binding = loaded
    return binding
  } catch (e) {
    const missing = !fs.existsSync(file)
    const platforms = PREBUILT.map((name) => name.slice("goatly-image.".length, -".node".length))
    loadError = new Error(
      missing
        ? `@goatly/image: the image processing addon for ${process.platform}-${process.arch} is missing (${file}): ` +
            `the package comes with one for ${platforms.join(", ")} only. ` +
            `Build it with "node ${path.join(NATIVE_DIR, "..", "scripts", "build-native.mjs")}" (needs Rust and libvips 8.15 or later with its development files), ` +
            `or set GOATLY_IMAGE_NATIVE to the path of a built addon.`
        : /libvips-cpp|libvips-42\.dll/.test((e as Error).message)
          ? `@goatly/image: could not load the image processing addon ${file}: ${(e as Error).message}. ` +
            `It loads libvips from ${bundledLibvips()}, an optional dependency of @goatly/image for this platform: ` +
            `install it (optional dependencies were left out, e.g. "npm install --omit=optional", or node_modules was installed on another platform).`
          : `@goatly/image: could not load the image processing addon ${file}: ${(e as Error).message}. ` +
            `It links the system's libvips (8.15 or later) dynamically: install libvips (e.g. "apt install libvips42t64", or "apt install libvips42" before Ubuntu 24.04 and Debian 13; "brew install vips").`,
      { cause: e },
    )
    throw loadError
  }
}

/** whether the addon loads here (e.g. to skip tests) */
export function hasNative(): boolean {
  try {
    loadNative()
    return true
  } catch {
    return false
  }
}
