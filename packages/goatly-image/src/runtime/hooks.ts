import type { CSSProperties, HTMLAttributes, ImgHTMLAttributes } from "react"
import { EVERY_BREAKPOINT, generateImageData } from "./image-utils"
import type { IGatsbyImageHelperArgs, IImage, ImageFormat, Layout } from "./image-utils"
import type { IGatsbyImageData, MainImageProps, PlaceholderProps } from "./types"

/** native lazy loading: https://addyosmani.com/blog/lazy-loading/ */
export const hasNativeLazyLoadSupport = (): boolean =>
  typeof HTMLImageElement !== `undefined` && `loading` in HTMLImageElement.prototype

/** whether the plugin is in gatsby-config: its styles are then in the head, not inline */
export function gatsbyImageIsInstalled(): boolean {
  return typeof GATSBY___IMAGE !== `undefined` && !!GATSBY___IMAGE
}

export type IGatsbyImageDataParent<T = unknown> = T & { gatsbyImageData: IGatsbyImageData }
export type IGatsbyImageParent<T = unknown> = T & { gatsbyImage: IGatsbyImageData }
export type FileNode = { id?: string; childImageSharp?: IGatsbyImageDataParent<object> | null }

export type ImageDataLike =
  | FileNode
  | IGatsbyImageDataParent
  | IGatsbyImageParent
  | IGatsbyImageData

const isGatsbyImageData = (node: any): node is IGatsbyImageData =>
  // (a deep prop, to be sure)
  Boolean(node?.images?.fallback?.src)

const isGatsbyImageDataParent = (node: any): node is IGatsbyImageDataParent =>
  Boolean(node?.gatsbyImageData)

const isGatsbyImageParent = (node: any): node is IGatsbyImageParent => Boolean(node?.gatsbyImage)

export const getImage = (node: ImageDataLike | null | undefined): IGatsbyImageData | undefined => {
  if (isGatsbyImageData(node)) return node
  if (isGatsbyImageDataParent(node)) return node.gatsbyImageData
  // (the gatsbyImage field of Gatsby's image CDN)
  if (isGatsbyImageParent(node)) return node.gatsbyImage
  return (node as FileNode | null | undefined)?.childImageSharp?.gatsbyImageData
}

export const getSrc = (node: ImageDataLike): string | undefined =>
  getImage(node)?.images?.fallback?.src

export const getSrcSet = (node: ImageDataLike): string | undefined =>
  getImage(node)?.images?.fallback?.srcSet

export function getWrapperProps(
  width: number,
  height: number,
  layout: Layout,
): Pick<HTMLAttributes<HTMLElement>, "className" | "style"> & {
  "data-gatsby-image-wrapper": string
} {
  const wrapperStyle: CSSProperties = {}
  let className = `gatsby-image-wrapper`
  // (without the plugin's styles, inline)
  if (!gatsbyImageIsInstalled()) {
    wrapperStyle.position = `relative`
    wrapperStyle.overflow = `hidden`
  }
  if (layout === `fixed`) {
    wrapperStyle.width = width
    wrapperStyle.height = height
  } else if (layout === `constrained`) {
    if (!gatsbyImageIsInstalled()) {
      wrapperStyle.display = `inline-block`
      wrapperStyle.verticalAlign = `top`
    }
    className = `gatsby-image-wrapper gatsby-image-wrapper-constrained`
  }
  return { className, "data-gatsby-image-wrapper": ``, style: wrapperStyle }
}

export interface IUrlBuilderArgs<OptionsType> {
  width: number
  height: number
  baseUrl: string
  format: ImageFormat
  options: OptionsType
}

export interface IGetImageDataArgs<OptionsType = Record<string, unknown>> {
  baseUrl: string
  /** for constrained and fixed images, the size of the image element */
  width?: number
  height?: number
  /** the source image's size, when known */
  sourceWidth?: number
  sourceHeight?: number
  /** with one dimension, gives the other */
  aspectRatio?: number
  layout?: Layout
  /** the URL of an image (a pure function) */
  urlBuilder: (args: IUrlBuilderArgs<OptionsType>) => string
  /** a data URI */
  placeholderURL?: string
  backgroundColor?: string
  /** for error messages */
  pluginName?: string
  /** without auto-format support, the formats to generate */
  formats?: Array<ImageFormat>
  breakpoints?: Array<number>
  /** passed to urlBuilder */
  options?: OptionsType
}

/** image data for GatsbyImage from an image CDN's URLs, in the browser too */
export function getImageData<OptionsType>({
  baseUrl,
  urlBuilder,
  sourceWidth,
  sourceHeight,
  pluginName = `getImageData`,
  formats = [`auto`],
  breakpoints,
  options,
  ...props
}: IGetImageDataArgs<OptionsType>): IGatsbyImageData {
  if (
    !breakpoints?.length &&
    (props.layout === `fullWidth` || (props.layout as string) === `FULL_WIDTH`)
  ) {
    breakpoints = EVERY_BREAKPOINT
  }
  const generateImageSource = (
    baseUrl: string,
    width: number,
    height: number,
    format: ImageFormat,
  ): IImage => ({
    width,
    height,
    format,
    src: urlBuilder({ baseUrl, width, height, options: options as OptionsType, format }),
  })
  const sourceMetadata: IGatsbyImageHelperArgs["sourceMetadata"] = {
    width: sourceWidth!,
    height: sourceHeight!,
    format: `auto`,
  }
  return generateImageData({
    ...props,
    pluginName,
    generateImageSource,
    filename: baseUrl,
    formats,
    breakpoints,
    sourceMetadata,
  })
}

export function getMainProps(
  isLoading: boolean,
  isLoaded: boolean,
  images: IGatsbyImageData["images"],
  loading?: "eager" | "lazy",
  style: CSSProperties = {},
): Partial<MainImageProps> & { shouldLoad: boolean; "data-main-image": string } {
  // (without the plugin's styles, inline)
  if (!gatsbyImageIsInstalled()) {
    style = {
      height: `100%`,
      left: 0,
      position: `absolute`,
      top: 0,
      transform: `translateZ(0)`,
      transition: `opacity 250ms linear`,
      width: `100%`,
      willChange: `opacity`,
      ...style,
    }
  }
  return {
    ...images,
    loading,
    shouldLoad: isLoading,
    "data-main-image": ``,
    style: { ...style, opacity: isLoaded ? 1 : 0 },
  }
}

export type PlaceholderImageAttrs = ImgHTMLAttributes<HTMLImageElement> &
  Pick<PlaceholderProps, "sources" | "fallback"> & { "data-placeholder-image"?: string }

export function getPlaceholderProps(
  placeholder: PlaceholderImageAttrs | undefined,
  isLoaded: boolean,
  layout: Layout,
  width?: number,
  height?: number,
  backgroundColor?: string,
  objectFit?: CSSProperties["objectFit"],
  objectPosition?: CSSProperties["objectPosition"],
): PlaceholderImageAttrs {
  const wrapperStyle: CSSProperties = {}
  if (backgroundColor) {
    wrapperStyle.backgroundColor = backgroundColor
    if (layout === `fixed`) {
      wrapperStyle.width = width
      wrapperStyle.height = height
      wrapperStyle.backgroundColor = backgroundColor
      wrapperStyle.position = `relative`
    } else if (layout === `constrained` || layout === `fullWidth`) {
      wrapperStyle.position = `absolute`
      wrapperStyle.top = 0
      wrapperStyle.left = 0
      wrapperStyle.bottom = 0
      wrapperStyle.right = 0
    }
  }
  if (objectFit) wrapperStyle.objectFit = objectFit
  if (objectPosition) wrapperStyle.objectPosition = objectPosition
  const result: PlaceholderImageAttrs = {
    ...placeholder,
    "aria-hidden": true,
    "data-placeholder-image": ``,
    style: { opacity: isLoaded ? 0 : 1, transition: `opacity 500ms linear`, ...wrapperStyle },
  }
  // (without the plugin's styles, inline)
  if (!gatsbyImageIsInstalled()) {
    result.style = { height: `100%`, left: 0, position: `absolute`, top: 0, width: `100%` }
  }
  return result
}

export interface IArtDirectedImage {
  media: string
  image: IGatsbyImageData
}

/**
 * Image data with art-directed images for media queries: `defaultImage` when none matches (its
 * width, height and layout are the image's: pass a className with media queries to size it)
 */
export function withArtDirection(
  defaultImage: IGatsbyImageData,
  artDirected: Array<IArtDirectedImage>,
): IGatsbyImageData {
  const { images, placeholder, ...props } = defaultImage
  const output: IGatsbyImageData = {
    ...props,
    images: { ...images, sources: [] },
    placeholder: placeholder && { ...placeholder, sources: [] },
  }
  artDirected.forEach(({ media, image }) => {
    if (!media) {
      if (process.env.NODE_ENV === `development`) {
        console.warn(
          "[gatsby-plugin-image] All art-directed images passed to must have a value set for `media`. Skipping.",
        )
      }
      return
    }
    if (image.layout !== defaultImage.layout && process.env.NODE_ENV === `development`) {
      console.warn(
        `[gatsby-plugin-image] Mismatched image layout: expected "${defaultImage.layout}" but received "${image.layout}". All art-directed images use the same layout as the default image`,
      )
    }
    output.images.sources!.push(
      ...(image.images.sources ?? []).map((source) => ({ ...source, media })),
      { media, srcSet: image.images.fallback!.srcSet! },
    )
    if (!output.placeholder) return
    output.placeholder.sources!.push({ media, srcSet: image.placeholder!.fallback! })
  })
  output.images.sources!.push(...(images.sources ?? []))
  if (placeholder?.sources) output.placeholder?.sources!.push(...placeholder.sources)
  return output
}
