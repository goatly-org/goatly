/**
 * The sizes of the images of gatsbyImageData (gatsby-plugin-sharp's utils): the same widths, so
 * the generated image data matches what Gatsby generates for the same arguments.
 */
import {
  DEFAULT_PIXEL_DENSITIES,
  dedupeAndSortDensities,
  getDimensionsAndAspectRatio,
  responsiveImageSizes as runtimeResponsiveImageSizes,
  type Fit,
} from "../runtime/image-utils"

export { getDimensionsAndAspectRatio, getSizes, getSrcSet } from "../runtime/image-utils"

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

/** the runtime's responsiveImageSizes (gatsby-plugin-image's copy of gatsby-plugin-sharp's) */
export function responsiveImageSizes({
  imgDimensions,
  transformOptions = {},
  ...args
}: ImageSizeArgs): ImageSizes {
  return runtimeResponsiveImageSizes({
    ...args,
    sourceMetadata: imgDimensions,
    fit: transformOptions.fit as Fit | undefined,
  })
}
