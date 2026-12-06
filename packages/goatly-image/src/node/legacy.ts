/**
 * gatsby-plugin-sharp's fixed, fluid and resize (gatsby-transformer-sharp's deprecated fields, and
 * the API of gatsby-plugin-sharp that plugins such as gatsby-remark-images call)
 */
import fs from "node:fs"
import path from "node:path"
import { createTransformObject, getPluginOptions, healOptions, type TransformArgs } from "./options"
import {
  generateBase64,
  getImageMetadata,
  publicDir,
  queueImages,
  reportError,
  type Base64Image,
  type ImageFile,
  type Reporter,
} from "./processing"

export interface ResizeResult {
  src: string
  absolutePath: string
  width: number
  height: number
  aspectRatio: number
  originalName: string
  finishedPromise: Promise<void>
}

/** one image (gatsby-plugin-sharp's queueImageResizing; the `resize` field) */
export async function queueImageResizing({
  file,
  args = {},
  reporter,
}: {
  file: ImageFile
  args?: TransformArgs
  reporter?: Reporter
}): Promise<ResizeResult> {
  const healed = healOptions(getPluginOptions(), args, file.extension)
  const metadata = await getImageMetadata(file)
  const transform = createTransformObject(healed)
  const { images, finished } = queueImages(file, metadata, [transform], {
    pathPrefix: args.pathPrefix,
    reporter,
  })
  const image = images[0]!
  return {
    src: image.src,
    absolutePath: image.absolutePath,
    width: image.width,
    height: image.height,
    aspectRatio: image.aspectRatio,
    originalName: image.originalName,
    finishedPromise: finished,
  }
}

/** a base64 data URI of the image (`base64` of fixed / fluid, and resize(base64: true)) */
export function base64({
  file,
  args,
  reporter,
}: {
  file: ImageFile
  args?: TransformArgs
  reporter?: Reporter
}): Promise<Base64Image | null> {
  return generateBase64(file, args, reporter)
}

function base64Args(options: TransformArgs, aspectRatio: number): TransformArgs {
  const base64Width = options.base64Width!
  return {
    background: options.background,
    duotone: options.duotone,
    grayscale: options.grayscale,
    rotate: options.rotate,
    trim: options.trim,
    toFormat: options.toFormat,
    toFormatBase64: options.toFormatBase64,
    cropFocus: options.cropFocus,
    fit: options.fit,
    width: base64Width,
    height: Math.max(1, Math.round(base64Width / aspectRatio)),
  }
}

export interface FluidResult {
  base64?: string
  aspectRatio: number
  src: string
  srcSet: string
  srcSetType: string
  sizes: string
  originalImg: string
  originalName: string
  density?: number
  presentationWidth: number
  presentationHeight: number
  tracedSVG?: string
}

/** responsive images (the `fluid` field) */
export async function fluid({
  file,
  args = {},
  reporter,
}: {
  file: ImageFile
  args?: TransformArgs
  reporter?: Reporter
}): Promise<FluidResult | null> {
  const options = healOptions(getPluginOptions(), args, file.extension)
  let metadata
  try {
    metadata = await getImageMetadata(file)
  } catch (e) {
    reportError(`Failed to retrieve metadata from image ${file.absolutePath}`, e, reporter)
    return null
  }
  const { width, height, density, format } = metadata
  const fixedDimension = options.maxWidth === undefined ? `maxHeight` : `maxWidth`
  const maxWidth = options.maxWidth ? Math.min(options.maxWidth, width) : undefined
  const maxHeight = options.maxHeight ? Math.min(options.maxHeight, height) : undefined
  const fixedValue = options[fixedDimension]!
  if (fixedValue < 1) {
    throw new Error(
      `${fixedDimension} has to be a positive int larger than zero (> 0), now it's ${fixedValue}`,
    )
  }
  const fluidSizes = [fixedValue]
  if (!options.srcSetBreakpoints || !options.srcSetBreakpoints.length) {
    fluidSizes.push(fixedValue / 4, fixedValue / 2, fixedValue * 1.5, fixedValue * 2)
  } else {
    for (const breakpoint of options.srcSetBreakpoints) {
      if (breakpoint < 1) {
        throw new Error(
          `All ints in srcSetBreakpoints should be positive ints larger than zero (> 0), found ${breakpoint}`,
        )
      }
      if (!fluidSizes.includes(breakpoint)) fluidSizes.push(breakpoint)
    }
  }
  const limit = fixedDimension === `maxWidth` ? width : height
  let filteredSizes = fluidSizes.filter((size) => size < limit)
  filteredSizes.push(limit)
  filteredSizes = filteredSizes.sort((a, b) => a - b)
  const dimensionAttr = fixedDimension === `maxWidth` ? `width` : `height`
  const otherDimensionAttr = fixedDimension === `maxWidth` ? `height` : `width`
  const densityOne = fixedDimension === `maxWidth` ? maxWidth : maxHeight
  const imageWithDensityOneIndex = filteredSizes.findIndex((size) => size === densityOne)
  const transforms = filteredSizes.map((size) => {
    const transform = createTransformObject(options)
    if (transform[otherDimensionAttr]) transform[otherDimensionAttr] = undefined
    transform[dimensionAttr] = Math.round(size)
    if (options.maxWidth !== undefined && options.maxHeight !== undefined) {
      transform.height =
        options.fit === `inside`
          ? Math.round(size * (maxHeight! / maxWidth!))
          : Math.round(size * (options.maxHeight / options.maxWidth))
    }
    return transform
  })
  const { images } = queueImages(file, metadata, transforms, {
    pathPrefix: options.pathPrefix,
    reporter,
  })
  let base64Image: Base64Image | null = null
  if (options.base64) {
    base64Image = await generateBase64(file, base64Args(options, images[0]!.aspectRatio), reporter)
  }
  const originalImg = images.reduce((a, b) => (b.width > a.width ? b : a)).src
  const fallbackSrc = images.reduce((a, b) =>
    Math.abs(fixedValue - b[dimensionAttr]) < Math.abs(fixedValue - a[dimensionAttr]) ? b : a,
  ).src
  const srcSet = images.map((image) => `${image.src} ${Math.round(image.width)}w`).join(`,\n`)
  const srcSetType =
    {
      png: `image/png`,
      jpg: `image/jpeg`,
      webp: `image/webp`,
      avif: `image/avif`,
    }[options.toFormat] ?? `image/${format}`
  // (the image the size is for, or the largest when the image is smaller)
  const imageWithDensityOne = images[imageWithDensityOneIndex] ?? images[images.length - 1]!
  const presentationWidth = imageWithDensityOne.width
  const presentationHeight = imageWithDensityOne.height
  const sizes = options.sizes || `(max-width: ${presentationWidth}px) 100vw, ${presentationWidth}px`
  return {
    base64: (options.base64 && base64Image?.src) || undefined,
    aspectRatio: images[0]!.aspectRatio,
    src: fallbackSrc,
    srcSet,
    srcSetType,
    sizes,
    originalImg,
    originalName: file.base,
    density,
    presentationWidth,
    presentationHeight,
    tracedSVG: undefined,
  }
}

export interface FixedResult {
  base64?: string
  aspectRatio: number
  width: number
  height: number
  src: string
  srcSet: string
  originalName: string
  tracedSVG?: string
}

/** images for 1x, 1.5x and 2x screens (the `fixed` field) */
export async function fixed({
  file,
  args = {},
  reporter,
}: {
  file: ImageFile
  args?: TransformArgs
  reporter?: Reporter
}): Promise<FixedResult | null> {
  const options = healOptions(getPluginOptions(), args, file.extension)
  const fixedDimension = options.width === undefined ? `height` : `width`
  const fixedValue = options[fixedDimension]!
  const sizes = [fixedValue, fixedValue * 1.5, fixedValue * 2]
  let dimensions
  try {
    dimensions = await getImageMetadata(file)
  } catch (e) {
    reportError(`Failed to retrieve metadata from image ${file.absolutePath}`, e, reporter)
    return null
  }
  const filteredSizes = sizes.filter((size) => size <= dimensions[fixedDimension])
  if (filteredSizes.length === 0) {
    filteredSizes.push(dimensions[fixedDimension])
    reporter?.warn(
      `The requested ${fixedDimension} "${fixedValue}px" for a resolutions field for the file ${file.absolutePath} was larger than the actual image ${fixedDimension} of ${dimensions[fixedDimension]}px! If possible, replace the current image with a larger one.`,
    )
  }
  const transforms = filteredSizes
    .sort((a, b) => a - b)
    .map((size) => {
      const transform = createTransformObject(options)
      transform[fixedDimension] = Math.round(size)
      if (options.width !== undefined && options.height !== undefined) {
        transform.height = Math.round(size * (options.height / options.width))
      }
      return transform
    })
  const { images } = queueImages(file, dimensions, transforms, {
    pathPrefix: options.pathPrefix,
    reporter,
  })
  let base64Image: Base64Image | null = null
  if (options.base64) {
    base64Image = await generateBase64(file, base64Args(options, images[0]!.aspectRatio), reporter)
  }
  const resolutions = [`1x`, `1.5x`, `2x`]
  const srcSet = images.map((image, i) => `${image.src} ${resolutions[i]}`).join(`,\n`)
  return {
    base64: (options.base64 && base64Image?.src) || undefined,
    aspectRatio: images[0]!.aspectRatio,
    width: images[0]!.width,
    height: images[0]!.height,
    src: images[0]!.src,
    srcSet,
    originalName: file.base,
    tracedSVG: undefined,
  }
}

const copying = new Map<string, Promise<void>>()

/** the image itself, copied to public/static (the `original` field) */
export async function original({
  file,
  pathPrefix = ``,
  reporter,
}: {
  file: ImageFile & { ext?: string }
  pathPrefix?: string
  reporter?: Reporter
}): Promise<{ width: number; height: number; src: string }> {
  const { width, height } = await getImageMetadata(file)
  const ext = file.ext ?? (file.extension ? `.${file.extension}` : ``)
  const imageName = `${file.name}-${file.internal.contentDigest}${ext}`
  const publicPath = path.join(publicDir(), `static`, imageName)
  if (!copying.has(publicPath) && !fs.existsSync(publicPath)) {
    const copy = (async () => {
      await fs.promises.mkdir(path.dirname(publicPath), { recursive: true })
      // (to a temporary file first: the dev server must never serve half of it)
      const tmp = `${publicPath}.${process.pid}.tmp`
      await fs.promises.copyFile(file.absolutePath, tmp)
      try {
        await fs.promises.rename(tmp, publicPath)
      } catch (e) {
        await fs.promises.rm(tmp, { force: true })
        // (another process copied it meanwhile)
        if (!fs.existsSync(publicPath)) throw e
      }
    })().catch((e) =>
      reportError(`error copying file from ${file.absolutePath} to ${publicPath}`, e, reporter),
    )
    copying.set(publicPath, copy)
  }
  // (awaited: a build may end once the queries ran)
  await copying.get(publicPath)
  return { width, height, src: `${pathPrefix}/static/${encodeURIComponent(imageName)}` }
}
