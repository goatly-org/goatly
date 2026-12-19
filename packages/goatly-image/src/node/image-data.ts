import { createTransformObject, mergeDefaults, type TransformArgs } from "./options"
import {
  generateBase64,
  getImageMetadata,
  queueImages,
  type ImageFile,
  type Reporter,
  type ScheduleMode,
} from "./processing"
import { calculateImageSizes, getSizes, getSrcSet, type Layout } from "./sizes"
import { DEFAULT_BREAKPOINTS } from "../runtime/image-utils"

const DEFAULT_BLURRED_IMAGE_WIDTH = 20

/** gatsbyImageData's arguments (and StaticImage's props) */
export interface ImageDataArgs {
  layout?: Layout
  formats?: string[]
  placeholder?: "dominantColor" | "blurred" | "tracedSVG" | "none"
  tracedSVGOptions?: Record<string, unknown>
  width?: number
  height?: number
  aspectRatio?: number
  sizes?: string
  quality?: number
  transformOptions?: {
    fit?: string
    cropFocus?: number | string
    duotone?: { highlight: string; shadow: string; opacity?: number } | false
    grayscale?: boolean
    rotate?: number
    trim?: number | false
  }
  jpgOptions?: { quality?: number; progressive?: boolean }
  pngOptions?: { quality?: number; compressionSpeed?: number }
  webpOptions?: { quality?: number }
  avifOptions?: { quality?: number; lossless?: boolean; speed?: number }
  blurredOptions?: { width?: number; toFormat?: string }
  breakpoints?: number[]
  outputPixelDensities?: number[]
  backgroundColor?: string
}

export interface GatsbyImageData {
  layout: Layout
  width: number
  height: number
  backgroundColor?: string
  images: {
    fallback?: { src: string; srcSet?: string; sizes?: string }
    sources?: Array<{ srcSet: string; type?: string; media?: string; sizes?: string }>
  }
  placeholder?: { fallback?: string; sources?: unknown[] }
}

export interface GenerateImageDataOptions {
  file: ImageFile
  args: ImageDataArgs
  pathPrefix?: string
  reporter: Reporter
  /** "direct": process the images at once (`finished` says when they are written) */
  mode?: ScheduleMode
}

function normalizeFormat(format: string): string {
  return format === `jpeg` ? `jpg` : format
}

/** the jpgOptions… of a format, as transform arguments (those set) */
function formatOptions(format: string | undefined, args: ImageDataArgs): Partial<TransformArgs> {
  return Object.fromEntries(
    Object.entries(formatArgs(format, args) ?? {}).filter(([, v]) => v !== undefined),
  )
}

function formatArgs(format: string | undefined, args: ImageDataArgs) {
  switch (format) {
    case `jpg`:
      return (
        args.jpgOptions && {
          quality: args.jpgOptions.quality,
          jpegProgressive: args.jpgOptions.progressive,
        }
      )
    case `png`:
      return (
        args.pngOptions && {
          quality: args.pngOptions.quality,
          pngCompressionSpeed: args.pngOptions.compressionSpeed,
        }
      )
    case `webp`:
      return args.webpOptions && { quality: args.webpOptions.quality }
    case `avif`:
      return (
        args.avifOptions && {
          quality: args.avifOptions.quality,
          lossless: args.avifOptions.lossless,
          speed: args.avifOptions.speed,
        }
      )
    default:
      return undefined
  }
}

let warnedTracedSVG = false

/**
 * The image data of an image for GatsbyImage (gatsby-plugin-sharp's generateImageData), with its
 * images queued (see scheduleJob)
 */
export async function generateImageDataWithJobs({
  file,
  args: givenArgs,
  pathPrefix = ``,
  reporter,
  mode,
}: GenerateImageDataOptions): Promise<{
  imageData: GatsbyImageData | undefined
  finished: Promise<unknown>
}> {
  const args = mergeDefaults({ ...givenArgs }) as ImageDataArgs
  const finished: Array<Promise<void>> = []
  const done = () => Promise.all(finished)
  let {
    layout = `constrained`,
    placeholder = `dominantColor`,
    transformOptions = {},
    quality,
    backgroundColor,
  } = args
  args.formats = args.formats || [`auto`, `webp`]
  if (layout === `fullWidth`) {
    args.breakpoints = args.breakpoints?.length ? args.breakpoints : DEFAULT_BREAKPOINTS
  }
  if (placeholder === `tracedSVG`) {
    if (!warnedTracedSVG) {
      warnedTracedSVG = true
      reporter.warn(
        `"TRACED_SVG" placeholder argument value is no longer supported (used in gatsbyImageData processing), falling back to "DOMINANT_COLOR". See https://gatsby.dev/tracesvg-removal/`,
      )
    }
    placeholder = `dominantColor`
  }
  const { fit = `cover`, cropFocus = 17, duotone } = transformOptions
  if (duotone && (!duotone.highlight || !duotone.shadow)) {
    reporter.warn(
      `Invalid duotone option specified for ${file.absolutePath}, ignoring. Please pass an object to duotone with the keys "highlight" and "shadow" set to the corresponding hex values you want to use.`,
    )
  }
  let metadata
  try {
    metadata = await getImageMetadata(file, placeholder === `dominantColor`)
  } catch (e) {
    reporter.error(
      { context: { sourceMessage: `Failed to process image ${file.absolutePath}` } },
      e as Error,
    )
    return { imageData: undefined, finished: done() }
  }
  if ((args.width || args.height) && layout === `fullWidth`) {
    reporter.warn(
      `Specifying fullWidth images will ignore the width and height arguments, you may want a constrained image instead. Otherwise, use the breakpoints argument.`,
    )
    args.width = metadata?.width
    args.height = undefined
  }
  if (!args.width && !args.height && metadata.width) args.width = metadata.width
  if (args.aspectRatio) {
    if (args.width && args.height) {
      reporter.warn(
        `Specifying aspectRatio along with both width and height will cause aspectRatio to be ignored.`,
      )
    } else if (args.width) {
      args.height = args.width / args.aspectRatio
    } else if (args.height) {
      args.width = args.height * args.aspectRatio
    }
  }
  const formats = new Set(args.formats.map((f) => (f ? f.toLowerCase() : f)))
  let useAuto = formats.has(``) || formats.has(`auto`) || formats.size === 0
  if (formats.has(`jpg`) && formats.has(`png`)) {
    reporter.warn(
      `Specifying both "jpg" and "png" formats is not supported and will be ignored. Please use "auto" instead.`,
    )
    useAuto = true
  }
  let primaryFormat: string | undefined
  if (useAuto) {
    primaryFormat = normalizeFormat(metadata?.format || file.extension)
  } else if (formats.has(`png`)) {
    primaryFormat = `png`
  } else if (formats.has(`jpg`)) {
    primaryFormat = `jpg`
  } else if (formats.has(`webp`)) {
    primaryFormat = `webp`
  } else if (formats.has(`avif`)) {
    reporter.warn(
      `Image ${file.relativePath ?? file.base} specified only AVIF format, with no fallback format. This will mean your site cannot be viewed in all browsers.`,
    )
    primaryFormat = `avif`
  }
  const options = formatOptions(primaryFormat, args)
  const imageSizes = calculateImageSizes({
    filename: file.absolutePath,
    layout,
    width: args.width,
    height: args.height,
    transformOptions,
    outputPixelDensities: args.outputPixelDensities,
    breakpoints: args.breakpoints,
    imgDimensions: metadata,
    reporter,
  })
  const sharedOptions: TransformArgs = {
    quality,
    ...transformOptions,
    duotone: duotone || undefined,
    trim: transformOptions.trim || undefined,
    fit,
    cropFocus,
    background: backgroundColor,
  }
  const transformsFor = (format: string, formatArgs: Partial<TransformArgs>) =>
    imageSizes.sizes.map((outputWidth) => {
      const width = Math.round(outputWidth)
      return createTransformObject({
        ...sharedOptions,
        ...formatArgs,
        width,
        height: Math.round(width / imageSizes.aspectRatio),
        toFormat: format,
      })
    })
  const queue = (transforms: TransformArgs[]) => {
    const { images, finished: written } = queueImages(file, metadata, transforms, {
      pathPrefix,
      reporter,
      mode,
    })
    finished.push(written)
    return images
  }
  if (!primaryFormat) return { imageData: undefined, finished: done() }
  const otherFormats = [`avif`, `webp`].filter((f) => f !== primaryFormat && formats.has(f))
  const transforms = [
    transformsFor(primaryFormat, options),
    ...otherFormats.map((format) => transformsFor(format, formatOptions(format, args))),
  ]
  // The outputs of all the formats as one job (gatsby-plugin-sharp makes one per format): the
  // addon decodes the source once for them, and runs them side by side, so that a job's longest
  // output doesn't leave CPUs idle
  const allImages = queue(transforms.flat())
  const imagesOf = (index: number) => {
    const start = transforms.slice(0, index).reduce((sum, t) => sum + t.length, 0)
    return allImages.slice(start, start + transforms[index]!.length)
  }
  const images = imagesOf(0)
  const srcSet = getSrcSet(images)
  const sizes = args.sizes || getSizes(imageSizes.unscaledWidth, layout)
  const primaryIndex =
    layout === `fullWidth`
      ? imageSizes.sizes.length - 1
      : imageSizes.sizes.findIndex((size) => size === Math.round(imageSizes.unscaledWidth))
  if (primaryIndex === -1) {
    reporter.error(
      `No image of the specified size found. Images may not have been processed correctly.`,
    )
    return { imageData: undefined, finished: done() }
  }
  const primaryImage = images[primaryIndex]
  if (!images.length || !primaryImage) return { imageData: undefined, finished: done() }
  const imageProps: Partial<GatsbyImageData> & Pick<GatsbyImageData, "images"> = {
    layout,
    placeholder: undefined,
    backgroundColor,
    images: { fallback: { src: primaryImage.src, srcSet, sizes }, sources: [] },
  }
  for (const [i, format] of otherFormats.entries()) {
    const formatImages = imagesOf(i + 1)
    imageProps.images.sources!.push({
      srcSet: getSrcSet(formatImages),
      type: `image/${format}`,
      sizes,
    })
  }
  if (placeholder === `blurred`) {
    const placeholderWidth = args.blurredOptions?.width || DEFAULT_BLURRED_IMAGE_WIDTH
    const base64 = await generateBase64(
      file,
      {
        ...sharedOptions,
        ...options,
        toFormatBase64: args.blurredOptions?.toFormat,
        width: placeholderWidth,
        height: Math.max(1, Math.round(placeholderWidth / imageSizes.aspectRatio)),
      },
      reporter,
    )
    if (base64) imageProps.placeholder = { fallback: base64.src }
  } else if (metadata?.dominantColor) {
    imageProps.backgroundColor = metadata.dominantColor
  }
  const aspectRatio = primaryImage.aspectRatio || 1
  switch (layout) {
    case `fixed`:
      imageProps.width = imageSizes.presentationWidth
      imageProps.height = imageSizes.presentationHeight
      break
    case `fullWidth`:
      imageProps.width = 1
      imageProps.height = 1 / aspectRatio
      break
    case `constrained`:
      imageProps.width = args.width || primaryImage.width || 1
      imageProps.height = (imageProps.width || 1) / aspectRatio
  }
  return { imageData: imageProps as GatsbyImageData, finished: done() }
}

export async function generateImageData(
  options: GenerateImageDataOptions,
): Promise<GatsbyImageData | undefined> {
  return (await generateImageDataWithJobs(options)).imageData
}
