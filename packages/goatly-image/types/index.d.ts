/**
 * gatsby-plugin-image's API (imports of `gatsby-plugin-image` resolve to this package in a site
 * that has @goatly/image in gatsby-config)
 */
import type {
  CSSProperties,
  ElementType,
  FunctionComponent,
  ImgHTMLAttributes,
  ReactEventHandler,
} from "react"

export type Fit = "cover" | "fill" | "inside" | "outside" | "contain"
export type Layout = "fixed" | "fullWidth" | "constrained"
export type ImageFormat = "jpg" | "png" | "webp" | "avif" | "auto" | ""

export interface IResponsiveImageProps {
  sizes?: string
  srcSet: string
}

export type SourceProps = IResponsiveImageProps &
  ({ media: string; type?: string } | { media?: string; type: string })

export type FallbackProps = { src: string } & Partial<IResponsiveImageProps>

export type PictureProps = ImgHTMLAttributes<HTMLImageElement> & {
  fallback?: FallbackProps
  sources?: Array<SourceProps>
  alt: string
  shouldLoad?: boolean
}

export type MainImageProps = PictureProps

export type PlaceholderProps = ImgHTMLAttributes<HTMLImageElement> & {
  fallback?: string
  sources?: Array<SourceProps>
}

export interface IGatsbyImageData {
  layout: Layout
  width: number
  height: number
  backgroundColor?: string
  images: Pick<MainImageProps, "sources" | "fallback">
  placeholder?: Pick<PlaceholderProps, "sources" | "fallback">
}

export interface GatsbyImageProps extends Omit<
  ImgHTMLAttributes<HTMLImageElement>,
  "placeholder" | "onLoad" | "src" | "srcSet" | "width" | "height"
> {
  alt: string
  as?: ElementType
  className?: string
  class?: string
  imgClassName?: string
  image: IGatsbyImageData
  imgStyle?: CSSProperties
  backgroundColor?: string
  objectFit?: CSSProperties["objectFit"]
  objectPosition?: CSSProperties["objectPosition"]
  onLoad?: (props: { wasCached: boolean }) => void
  onError?: ReactEventHandler<HTMLImageElement>
  onStartLoad?: (props: { wasCached: boolean }) => void
}

export interface ISharpGatsbyImageArgs {
  layout?: Layout
  formats?: Array<ImageFormat>
  placeholder?: "tracedSVG" | "dominantColor" | "blurred" | "none"
  tracedSVGOptions?: Record<string, unknown>
  width?: number
  height?: number
  aspectRatio?: number
  sizes?: string
  quality?: number
  transformOptions?: {
    fit?: Fit
    cropFocus?: number | string
    duotone?: { highlight: string; shadow: string; opacity?: number }
    grayscale?: boolean
    rotate?: number
    trim?: number
  }
  jpgOptions?: Record<string, unknown>
  pngOptions?: Record<string, unknown>
  webpOptions?: Record<string, unknown>
  avifOptions?: Record<string, unknown>
  blurredOptions?: { width?: number; toFormat?: ImageFormat }
  breakpoints?: Array<number>
  outputPixelDensities?: Array<number>
  backgroundColor?: string
}

export interface IStaticImageProps
  extends Omit<GatsbyImageProps, "image">, Omit<ISharpGatsbyImageArgs, "backgroundColor"> {
  /** a path relative to the file, or a URL: a static value (it is read at build time) */
  src: string
  filename?: string
}

export interface IImage {
  src: string
  width: number
  height: number
  format: ImageFormat
}

export interface IGatsbyImageHelperArgs {
  pluginName: string
  generateImageSource: (
    filename: string,
    width: number,
    height: number,
    format: ImageFormat,
    fit?: Fit,
    options?: Record<string, unknown>,
  ) => IImage
  layout?: Layout
  formats?: Array<ImageFormat>
  filename: string
  placeholderURL?: string
  width?: number
  height?: number
  sizes?: string
  reporter?: { warn(message: string): void }
  sourceMetadata?: { width: number; height: number; format: ImageFormat }
  fit?: Fit
  options?: Record<string, unknown>
  breakpoints?: Array<number>
  backgroundColor?: string
  aspectRatio?: number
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
  width?: number
  height?: number
  sourceWidth?: number
  sourceHeight?: number
  aspectRatio?: number
  layout?: Layout
  urlBuilder: (args: IUrlBuilderArgs<OptionsType>) => string
  placeholderURL?: string
  backgroundColor?: string
  pluginName?: string
  formats?: Array<ImageFormat>
  breakpoints?: Array<number>
  options?: OptionsType
}

export interface IArtDirectedImage {
  media: string
  image: IGatsbyImageData
}

export type IGatsbyImageDataParent<T = unknown> = T & { gatsbyImageData: IGatsbyImageData }
export type IGatsbyImageParent<T = unknown> = T & { gatsbyImage: IGatsbyImageData }
export type FileNode = { id?: string; childImageSharp?: IGatsbyImageDataParent<object> | null }
export type ImageDataLike =
  | FileNode
  | IGatsbyImageDataParent
  | IGatsbyImageParent
  | IGatsbyImageData

export declare const GatsbyImage: FunctionComponent<GatsbyImageProps>
export declare const StaticImage: FunctionComponent<IStaticImageProps>
export declare const Placeholder: FunctionComponent<PlaceholderProps>
export declare const MainImage: FunctionComponent<MainImageProps>

export declare function getImage(
  node: ImageDataLike | null | undefined,
): IGatsbyImageData | undefined
export declare function getSrc(node: ImageDataLike): string | undefined
export declare function getSrcSet(node: ImageDataLike): string | undefined
export declare function getImageData<OptionsType>(
  args: IGetImageDataArgs<OptionsType>,
): IGatsbyImageData
export declare function withArtDirection(
  defaultImage: IGatsbyImageData,
  artDirected: Array<IArtDirectedImage>,
): IGatsbyImageData
export declare function generateImageData(args: IGatsbyImageHelperArgs): IGatsbyImageData
export declare function getLowResolutionImageURL(
  args: IGatsbyImageHelperArgs,
  width?: number,
): string
