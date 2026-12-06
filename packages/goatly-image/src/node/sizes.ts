/**
 * The sizes of the images of gatsbyImageData (gatsby-plugin-sharp's utils): the same widths, so
 * the generated image data matches what Gatsby generates for the same arguments.
 */

export type Layout = "fixed" | "fullWidth" | "constrained"

export interface Dimensions {
  width: number
  height: number
}

export interface Reporter {
  warn(message: string): void
}

export interface ImageSizes {
  sizes: number[]
  aspectRatio: number
  presentationWidth: number
  presentationHeight: number
  unscaledWidth: number
}

export interface ImageSizeArgs {
  filename: string
  imgDimensions: Dimensions
  width?: number
  height?: number
  layout?: Layout
  transformOptions?: { fit?: string }
  outputPixelDensities?: number[]
  breakpoints?: number[]
  reporter: Reporter
}

const DEFAULT_PIXEL_DENSITIES = [0.25, 0.5, 1, 2]
const DEFAULT_FLUID_SIZE = 800

const dedupeAndSortDensities = (values: number[]) =>
  Array.from(new Set([1, ...values])).sort((a, b) => a - b)

export function calculateImageSizes(args: ImageSizeArgs): ImageSizes {
  const { width, height, layout, filename, reporter } = args
  const erroneous = Object.entries({ width, height }).filter(
    ([, size]) => typeof size === `number` && size < 1,
  )
  if (erroneous.length) {
    throw new Error(
      `Specified dimensions for images must be positive numbers (> 0). Problem dimensions you have are ${erroneous
        .map((dim) => dim.join(`: `))
        .join(`, `)}`,
    )
  }
  if (layout === `fixed`) return fixedImageSizes(args)
  if (layout === `fullWidth` || layout === `constrained`) return responsiveImageSizes(args)
  reporter.warn(
    `No valid layout was provided for the image at ${filename}. Valid image layouts are fixed, fullWidth, and constrained.`,
  )
  const { width: w, height: h } = args.imgDimensions
  return {
    sizes: [],
    aspectRatio: w / h,
    presentationWidth: w,
    presentationHeight: h,
    unscaledWidth: w,
  }
}

export function fixedImageSizes({
  filename,
  imgDimensions,
  width,
  height,
  transformOptions = {},
  outputPixelDensities = DEFAULT_PIXEL_DENSITIES,
  reporter,
}: ImageSizeArgs): ImageSizes {
  let aspectRatio = imgDimensions.width / imgDimensions.height
  const { fit = `cover` } = transformOptions
  const densities = dedupeAndSortDensities(outputPixelDensities)
  if (width && height) {
    const calculated = getDimensionsAndAspectRatio(imgDimensions, { width, height, fit })
    width = calculated.width
    height = calculated.height
    aspectRatio = calculated.aspectRatio
  }
  if (!width && !height) width = 400
  if (!width) width = Math.round(height! * aspectRatio)
  const originalWidth = width
  const isTopSizeOverriden =
    imgDimensions.width < width || imgDimensions.height < (height as number)
  if (isTopSizeOverriden) {
    const fixedDimension = imgDimensions.width < width ? `width` : `height`
    reporter.warn(
      `The requested ${fixedDimension} "${fixedDimension === `width` ? width : height}px" for the image ${filename} was larger than the actual image ${fixedDimension} of ${imgDimensions[fixedDimension]}px. If possible, replace the current image with a larger one.`,
    )
    if (fixedDimension === `width`) {
      width = imgDimensions.width
      height = Math.round(width / aspectRatio)
    } else {
      height = imgDimensions.height
      width = height * aspectRatio
    }
  }
  const sizes = densities
    .filter((size) => size >= 1)
    .map((density) => Math.round(density * width!))
    .filter((size) => size <= imgDimensions.width)
  return {
    sizes,
    aspectRatio,
    presentationWidth: originalWidth,
    presentationHeight: Math.round(originalWidth / aspectRatio),
    unscaledWidth: width,
  }
}

export function responsiveImageSizes({
  imgDimensions,
  width,
  height,
  transformOptions = {},
  outputPixelDensities = DEFAULT_PIXEL_DENSITIES,
  breakpoints,
  layout,
}: ImageSizeArgs): ImageSizes {
  const { fit = `cover` } = transformOptions
  let sizes: number[]
  let aspectRatio = imgDimensions.width / imgDimensions.height
  const densities = dedupeAndSortDensities(outputPixelDensities)
  if (width && height) {
    const calculated = getDimensionsAndAspectRatio(imgDimensions, { width, height, fit })
    width = calculated.width
    height = calculated.height
    aspectRatio = calculated.aspectRatio
  }
  width = width && Math.min(width, imgDimensions.width)
  height = height && Math.min(height, imgDimensions.height)
  if (!width && !height) {
    width = Math.min(DEFAULT_FLUID_SIZE, imgDimensions.width)
    height = width / aspectRatio
  }
  if (!width) width = height! * aspectRatio
  const originalWidth = width
  const isTopSizeOverriden =
    imgDimensions.width < width || imgDimensions.height < (height as number)
  if (isTopSizeOverriden) {
    width = imgDimensions.width
    height = imgDimensions.height
  }
  width = Math.round(width)
  if (breakpoints && breakpoints.length > 0) {
    sizes = breakpoints.filter((size) => size <= imgDimensions.width)
    if (sizes.length < breakpoints.length && !sizes.includes(imgDimensions.width)) {
      sizes.push(imgDimensions.width)
    }
  } else {
    sizes = densities.map((density) => Math.round(density * width!))
    sizes = sizes.filter((size) => size <= imgDimensions.width)
  }
  if (layout === `constrained` && !sizes.includes(width)) sizes.push(width)
  sizes = sizes.sort((a, b) => a - b)
  return {
    sizes,
    aspectRatio,
    presentationWidth: originalWidth,
    presentationHeight: Math.round(originalWidth / aspectRatio),
    unscaledWidth: width,
  }
}

export const getSizes = (width: number, layout: Layout): string | undefined => {
  switch (layout) {
    case `constrained`:
      return `(min-width: ${width}px) ${width}px, 100vw`
    case `fixed`:
      return `${width}px`
    case `fullWidth`:
      return `100vw`
    default:
      return undefined
  }
}

export const getSrcSet = (images: Array<{ src: string; width: number }>): string =>
  images.map((image) => `${image.src} ${image.width}w`).join(`,\n`)

/** the size of an image resized to `options` with its `fit` (sharp's semantics) */
export function getDimensionsAndAspectRatio(
  dimensions: Dimensions,
  options: { width?: number; height?: number; fit?: string },
): { width: number; height: number; aspectRatio: number } {
  const imageAspectRatio = dimensions.width / dimensions.height
  let width = options.width!
  let height = options.height!
  switch (options.fit) {
    case `fill`: {
      width = options.width ? options.width : dimensions.width
      height = options.height ? options.height : dimensions.height
      break
    }
    case `inside`: {
      const widthOption = options.width ? options.width : Number.MAX_SAFE_INTEGER
      const heightOption = options.height ? options.height : Number.MAX_SAFE_INTEGER
      width = Math.min(widthOption, Math.round(heightOption * imageAspectRatio))
      height = Math.min(heightOption, Math.round(widthOption / imageAspectRatio))
      break
    }
    case `outside`: {
      const widthOption = options.width ? options.width : 0
      const heightOption = options.height ? options.height : 0
      width = Math.max(widthOption, Math.round(heightOption * imageAspectRatio))
      height = Math.max(heightOption, Math.round(widthOption / imageAspectRatio))
      break
    }
    default: {
      if (options.width && !options.height) {
        width = options.width
        height = Math.round(options.width / imageAspectRatio)
      }
      if (options.height && !options.width) {
        width = Math.round(options.height * imageAspectRatio)
        height = options.height
      }
    }
  }
  return { width, height, aspectRatio: width / height }
}
