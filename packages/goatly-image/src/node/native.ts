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
  webpLossless?: boolean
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
  hasProfile: boolean
}

export interface NativeBinding {
  processImage(
    input: string,
    operations: NativeOperation[],
    options?: NativeOptions,
  ): Promise<NativeOutput[]>
  metadata(input: string, options?: NativeOptions): Promise<NativeMetadata>
  dominantColor(input: string, options?: NativeOptions): Promise<string>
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

/** the package's native/ directory (from dist/node/ or src/node/) */
function nativeDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i++) {
    const candidate = path.join(dir, "native")
    if (fs.existsSync(path.join(candidate, "Cargo.toml"))) return candidate
    dir = path.dirname(dir)
  }
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native")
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
    : path.join(nativeDir(), binaryName())
  try {
    binding = createRequire(import.meta.url)(file) as NativeBinding
    return binding
  } catch (e) {
    const missing = !fs.existsSync(file)
    loadError = new Error(
      missing
        ? `@goatly/image: the image processing addon for ${process.platform}-${process.arch} is missing (${file}). ` +
            `Build it with "pnpm --filter @goatly/image build:native" (needs Rust and libvips 8.15 or later with its development files), ` +
            `or set GOATLY_IMAGE_NATIVE to the path of a built addon.`
        : `@goatly/image: could not load the image processing addon ${file}: ${(e as Error).message}. ` +
            `It links libvips (8.15 or later) dynamically: install libvips (e.g. "apt install libvips42", "brew install vips").`,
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
