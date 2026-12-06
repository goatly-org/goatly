import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { hexToRgb, parseColor } from "./colors"
import { loadNative, type NativeOperation, type NativeOptions } from "./native"
import {
  getPluginOptions,
  healOptions,
  nativeOptions,
  state,
  type CacheLike,
  type TransformArgs,
} from "./options"
import { getDimensionsAndAspectRatio, type Dimensions } from "./sizes"

/** the fields of a File node that image processing reads */
export interface ImageFile {
  absolutePath: string
  /** the file name without its extension */
  name: string
  extension: string
  /** the file name */
  base: string
  relativePath?: string
  internal: { contentDigest: string }
}

export interface Reporter {
  warn(message: string): void
  error(...args: any[]): void
  panicOnBuild?(...args: any[]): void
  verbose?(message: string): void
}

/** a set of outputs of one source image, written to `outputDir` (their `outputPath` is relative) */
export interface ImageJob {
  inputPath: string
  outputDir: string
  operations: NativeOperation[]
  options: NativeOptions
}

export const IMAGE_PROCESSING_JOB_NAME = `IMAGE_PROCESSING`

/** a failure that a build stops for (gatsby-plugin-sharp's reportError) */
export function reportError(message: string, error: unknown, reporter?: Reporter): void {
  if (reporter?.panicOnBuild) {
    reporter.panicOnBuild(
      { id: `gatsby-plugin-sharp-20000`, context: { sourceMessage: message } },
      error,
    )
  } else if (reporter) {
    reporter.error({ context: { sourceMessage: message } }, error)
  } else {
    console.error(message, error)
  }
}

export function publicDir(): string {
  return state().publicDir ?? path.join(process.cwd(), `public`)
}

/**
 * Writes `file` through a temporary file (`write` writes it) that is renamed into place: the dev
 * server never serves half of it. When the rename fails because another process wrote the file
 * meanwhile, theirs is kept.
 */
export async function writeAtomic(
  file: string,
  write: (tmp: string) => Promise<unknown>,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await write(tmp)
  try {
    await fs.promises.rename(tmp, file)
  } catch (e) {
    await fs.promises.rm(tmp, { force: true })
    if (!fs.existsSync(file)) throw e
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(`,`)}]`
  if (value && typeof value === `object`) {
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
      .join(`,`)}}`
  }
  return JSON.stringify(value) ?? `null`
}

export function digest(value: unknown, length = 32): string {
  return createHash(`md5`).update(stableStringify(value)).digest(`hex`).slice(0, length)
}

const FORMATS: Record<string, NativeOperation["format"]> = {
  jpg: `jpg`,
  jpeg: `jpg`,
  png: `png`,
  webp: `webp`,
  avif: `avif`,
  tif: `tif`,
  tiff: `tif`,
  gif: `gif`,
}

export function normalizeFormat(format: string | undefined): NativeOperation["format"] | undefined {
  return format ? FORMATS[format.toLowerCase()] : undefined
}

/** sharp's gravity and strategy constants (the values of the ImageCropFocus enum) */
const POSITIONS: Record<number, string> = {
  0: `centre`,
  1: `north`,
  2: `east`,
  3: `northeast`,
  4: `south`,
  6: `southeast`,
  8: `west`,
  9: `northwest`,
  12: `southwest`,
  16: `entropy`,
  17: `attention`,
}

export function position(cropFocus: unknown): string | undefined {
  if (typeof cropFocus === `number`) return POSITIONS[cropFocus]
  if (typeof cropFocus === `string` && cropFocus) {
    const value = cropFocus.toLowerCase()
    return value === `center` ? `centre` : value
  }
  return undefined
}

let warnedDuotone = false

/**
 * The addon's operation for an image's (healed) transform arguments, like gatsby-plugin-sharp's
 * processFile sets up sharp
 */
export function toNativeOperation(
  args: TransformArgs & { toFormat: string; quality: number },
  reporter?: Reporter,
): NativeOperation {
  const format = normalizeFormat(args.toFormat)
  if (!format) throw new Error(`Unsupported output format "${args.toFormat}"`)
  const quality =
    format === `jpg`
      ? args.jpegQuality || args.quality
      : format === `png`
        ? args.pngQuality || args.quality
        : format === `webp`
          ? args.webpQuality || args.quality
          : args.quality
  const op: NativeOperation = {
    format,
    width: args.width ? Math.round(args.width) : undefined,
    height: args.height ? Math.round(args.height) : undefined,
    fit: (args.fit as NativeOperation["fit"]) || `cover`,
    position: position(args.cropFocus) ?? `attention`,
    background: parseColor(args.background) ?? [0, 0, 0, 1],
  }
  if (format === `jpg`) op.jpegProgressive = args.jpegProgressive !== false
  if (format === `png`) {
    op.pngCompressionLevel = args.pngCompressionLevel ?? 9
    // (sharp quantizes PNGs to a palette whenever it gets a quality)
    if (quality) op.pngPalette = true
  }
  if (format === `avif`) {
    if (args.lossless) op.avifLossless = true
    // (sharp's former `speed`, 0–8: effort is 9 - speed)
    if (typeof args.speed === `number`) op.avifEffort = Math.max(0, Math.min(9, 9 - args.speed))
  }
  if (quality && format !== `gif`) op.quality = Math.max(1, Math.min(100, Math.round(quality)))
  if (args.grayscale) op.grayscale = true
  if (args.rotate) op.rotate = args.rotate
  if (args.trim) op.trim = typeof args.trim === `number` ? args.trim : 10
  if (args.duotone) {
    const highlight = hexToRgb(args.duotone.highlight)
    const shadow = hexToRgb(args.duotone.shadow)
    if (highlight && shadow) {
      op.duotone = { highlight, shadow }
      if (args.duotone.opacity) op.duotone.opacity = args.duotone.opacity
    } else if (!warnedDuotone) {
      warnedDuotone = true
      reporter?.warn(
        `Invalid duotone option specified, ignoring. Please pass an object to duotone with the keys "highlight" and "shadow" set to the corresponding hex values you want to use.`,
      )
    }
  }
  return op
}

export interface PreparedImage {
  src: string
  absolutePath: string
  width: number
  height: number
  aspectRatio: number
  originalName: string
  outputDir: string
  operation: NativeOperation
}

/**
 * The URL, path and size of one output of an image (gatsby-plugin-sharp's prepareQueue):
 * /static/<file digest>/<arguments digest>/<name>.<format>
 */
export function prepareImage(
  file: ImageFile,
  dimensions: Dimensions,
  args: TransformArgs,
  pathPrefix = ``,
  reporter?: Reporter,
): PreparedImage {
  const options = getPluginOptions()
  const healed = healOptions(options, args, file.extension)
  const operation = toNativeOperation(healed, reporter)
  const native = nativeOptions(options)
  // (the output's bytes depend on the operation and the encoder's options only)
  const argsDigest = digest({ operation, native }, 10)
  const extension = healed.toFormat
  const contentDigest = file.internal.contentDigest
  const outputDir = path.join(publicDir(), `static`, contentDigest)
  const relativePath = path.join(argsDigest, `${file.name}.${extension}`)
  const { width, height, aspectRatio } = getDimensionsAndAspectRatio(dimensions, args)
  return {
    src: `${pathPrefix}/static/${contentDigest}/${argsDigest}/${encodeURIComponent(file.name)}.${extension}`,
    absolutePath: path.join(outputDir, relativePath),
    width,
    height,
    aspectRatio,
    originalName: file.base,
    outputDir,
    operation: { ...operation, outputPath: relativePath },
  }
}

export type ScheduleMode = "auto" | "direct"

/**
 * Processes the outputs: in develop when they are requested (lazy.ts), in a build as a job
 * (createJobV2: de-duplicated, kept between builds, awaited before the build ends) and else (or
 * with mode "direct") at once. Returns when they are written, where that is known.
 */
export function scheduleJob(
  job: ImageJob,
  reporter?: Reporter,
  mode: ScheduleMode = `auto`,
): Promise<void> {
  const s = state()
  if (mode === `auto` && s.lazy) {
    s.lazy.register(job)
    return Promise.resolve()
  }
  const createJobV2 = mode === `auto` ? s.actions?.createJobV2 : undefined
  if (createJobV2) {
    return Promise.resolve(
      createJobV2({
        name: IMAGE_PROCESSING_JOB_NAME,
        inputPaths: [job.inputPath],
        outputDir: job.outputDir,
        args: { operations: job.operations, options: job.options },
      }),
    ).then(
      () => {},
      (e) => reportError(`error converting image ${job.inputPath}`, e, reporter),
    )
  }
  return runImageJob(job)
}

/** writes the outputs of a job that don't exist yet */
export async function runImageJob(job: ImageJob): Promise<void> {
  const operations = job.operations
    .map((op) => ({ ...op, outputPath: path.join(job.outputDir, op.outputPath!) }))
    // (an output's path names its source and arguments: one that exists is the same image)
    .filter((op) => !fs.existsSync(op.outputPath))
  if (operations.length) await loadNative().processImage(job.inputPath, operations, job.options)
}

/** queues the outputs of an image for `transforms` (gatsby-plugin-sharp's batchQueueImageResizing) */
export function queueImages(
  file: ImageFile,
  dimensions: Dimensions,
  transforms: TransformArgs[],
  options: { pathPrefix?: string; reporter?: Reporter; mode?: ScheduleMode } = {},
): { images: PreparedImage[]; finished: Promise<void> } {
  const images = transforms.map((t) =>
    prepareImage(file, dimensions, t, options.pathPrefix, options.reporter),
  )
  if (!images.length) return { images, finished: Promise.resolve() }
  const finished = scheduleJob(
    {
      inputPath: file.absolutePath,
      outputDir: images[0]!.outputDir,
      operations: images.map((i) => i.operation),
      options: nativeOptions(getPluginOptions()),
    },
    options.reporter,
    options.mode,
  )
  return { images, finished }
}

export interface ImageMetadata {
  width: number
  height: number
  format: string
  density?: number
  dominantColor?: string
}

const metadataCache = new Map<string, Promise<ImageMetadata>>()

function pluginCache(): CacheLike | undefined {
  return state().cache
}

/**
 * The size (upright) and format of an image and, with `dominantColor`, its dominant colour: kept
 * in the plugin cache by the file's content digest
 */
export async function getImageMetadata(
  file: ImageFile,
  dominantColor = false,
): Promise<ImageMetadata> {
  const key = `metadata-${file.internal.contentDigest}`
  // (a lookup with the dominant colour answers one without)
  const memoryKey = `${key}:${dominantColor}`
  let promise = metadataCache.get(`${key}:true`) ?? metadataCache.get(memoryKey)
  if (!promise) {
    promise = (async () => {
      const cache = pluginCache()
      const cached: ImageMetadata | undefined = await cache?.get(key)
      if (cached && (!dominantColor || cached.dominantColor)) return cached
      const meta = await loadNative().metadata(file.absolutePath, {
        failOn: getPluginOptions().failOn,
        dominantColor,
      })
      const metadata: ImageMetadata = {
        width: meta.width,
        height: meta.height,
        format: meta.format,
        density: meta.density,
        dominantColor: meta.dominantColor,
      }
      await cache?.set(key, metadata)
      return metadata
    })()
    metadataCache.set(memoryKey, promise)
    promise.catch(() => metadataCache.delete(memoryKey))
  }
  return promise
}

export interface Base64Image {
  src: string
  width: number
  height: number
  aspectRatio: number
  originalName: string
}

const base64Cache = new Map<string, Promise<Base64Image | null>>()

/** a small version of the image as a data URI (gatsby-plugin-sharp's generateBase64) */
export function generateBase64(
  file: ImageFile,
  args: TransformArgs = {},
  reporter?: Reporter,
): Promise<Base64Image | null> {
  const pluginOptions = getPluginOptions()
  const options = healOptions(pluginOptions, args, file.extension, {
    width: args.base64Width || pluginOptions.base64Width,
  })
  const base64Format = options.toFormatBase64 || pluginOptions.forceBase64Format
  if (base64Format) options.toFormat = base64Format
  // (sharp is set up for png, jpeg and webp here; other formats stay what the source is)
  if (![`png`, `jpg`, `jpeg`, `webp`].includes(options.toFormat)) {
    options.toFormat = [`png`, `jpg`, `jpeg`, `webp`].includes(file.extension.toLowerCase())
      ? file.extension.toLowerCase()
      : `png`
  }
  const operation = toNativeOperation(options, reporter)
  // (no PNG quality, so no palette, as gatsby-plugin-sharp's base64)
  delete operation.pngPalette
  if (operation.format === `png`) delete operation.quality
  const native = nativeOptions(pluginOptions)
  const key = `base64-${file.internal.contentDigest}-${digest({ operation, native })}`
  let promise = base64Cache.get(key)
  if (!promise) {
    promise = (async () => {
      const cache = pluginCache()
      const cached: Base64Image | undefined = await cache?.get(key)
      if (cached) return cached
      try {
        const [output] = await loadNative().processImage(file.absolutePath, [operation], native)
        const result: Base64Image = {
          src: `data:image/${output!.format};base64,${output!.data!.toString(`base64`)}`,
          width: output!.width,
          height: output!.height,
          aspectRatio: output!.width / output!.height,
          originalName: file.base,
        }
        await cache?.set(key, result)
        return result
      } catch (e) {
        reportError(
          `Failed to process image ${file.absolutePath}.\nIt is probably corrupt, so please try replacing it.  If it still fails, please open an issue with the image attached.`,
          e,
          reporter,
        )
        return null
      }
    })()
    base64Cache.set(key, promise)
  }
  return promise
}
