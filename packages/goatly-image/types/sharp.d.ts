/**
 * gatsby-plugin-sharp's programmatic API (fixed, fluid, resize…), for plugins that process images
 * themselves: goatly loads it for their `require("gatsby-plugin-sharp")` while @goatly/image is in
 * gatsby-config
 */

/** a File node (the fields that are read) */
export interface ImageFile {
  absolutePath: string
  name: string
  extension: string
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

/** gatsby-plugin-sharp's transform arguments (maxWidth, quality, toFormat, duotone…) */
export interface TransformArgs {
  [key: string]: unknown
  width?: number
  height?: number
  maxWidth?: number
  maxHeight?: number
  quality?: number
  toFormat?: string
  toFormatBase64?: string
  pathPrefix?: string
}

export interface PluginOptions {
  base64Width: number
  forceBase64Format: string
  useMozJpeg: boolean
  stripMetadata: boolean
  defaultQuality: number
  failOn: "none" | "truncated" | "error" | "warning"
  defaults?: Record<string, unknown>
  checkSupportedExtensions: boolean
}

export interface ResizeResult {
  src: string
  absolutePath: string
  width: number
  height: number
  aspectRatio: number
  originalName: string
  finishedPromise: Promise<void>
}

export interface Base64Image {
  src: string
  width: number
  height: number
  aspectRatio: number
  originalName: string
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

interface ImageArgs {
  file: ImageFile
  args?: TransformArgs
  reporter?: Reporter
}

export declare function queueImageResizing(args: ImageArgs): Promise<ResizeResult>
export { queueImageResizing as resize }
export declare function base64(args: ImageArgs): Promise<Base64Image | null>
export declare function fluid(args: ImageArgs): Promise<FluidResult | null>
export declare function fixed(args: ImageArgs): Promise<FixedResult | null>
export { fluid as sizes, fixed as resolutions }
export declare function traceSVG(args: ImageArgs): Promise<string | undefined>
export declare function getImageSizeAsync(
  file: ImageFile,
): Promise<{ width: number; height: number; type: string }>
export declare function getDominantColor(absolutePath: string): Promise<string>
/** whether the image has transparent pixels; null when it can't be read */
export declare function stats(args: {
  file: ImageFile
  reporter?: Reporter
}): Promise<{ isTransparent: boolean } | null>
export declare function getPluginOptions(): PluginOptions
export declare function setPluginOptions(options: Record<string, any> | undefined): PluginOptions

/** gatsbyImageData for a file (gatsby-plugin-sharp's generateImageData) */
export declare function generateImageData(options: {
  file: ImageFile
  args: import("./index").ISharpGatsbyImageArgs
  pathPrefix?: string
  reporter: Reporter
}): Promise<import("./index").IGatsbyImageData | undefined>
