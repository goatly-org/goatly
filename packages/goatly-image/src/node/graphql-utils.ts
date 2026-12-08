/**
 * gatsby-plugin-image/graphql-utils: helpers for source plugins that resolve gatsbyImageData
 * fields themselves (e.g. images on a CDN)
 */

export interface EnumDefinition {
  name: string
  values: Record<string, { value: unknown }>
}

export const ImageFormatType: EnumDefinition = {
  name: `GatsbyImageFormat`,
  values: {
    NO_CHANGE: { value: `` },
    AUTO: { value: `auto` },
    JPG: { value: `jpg` },
    PNG: { value: `png` },
    WEBP: { value: `webp` },
    AVIF: { value: `avif` },
  },
}

export const ImageLayoutType: EnumDefinition = {
  name: `GatsbyImageLayout`,
  values: {
    FIXED: { value: `fixed` },
    FULL_WIDTH: { value: `fullWidth` },
    CONSTRAINED: { value: `constrained` },
  },
}

export const ImagePlaceholderType: EnumDefinition = {
  name: `GatsbyImagePlaceholder`,
  values: {
    DOMINANT_COLOR: { value: `dominantColor` },
    TRACED_SVG: { value: `tracedSVG` },
    BLURRED: { value: `blurred` },
    NONE: { value: `none` },
  },
}

export interface GatsbyGraphQLResolverArgumentConfig<TValue = any> {
  description?: string
  type: string | string[]
  defaultValue?: TValue
}

export interface GatsbyGraphQLFieldConfig<TSource, TContext, TArgs> {
  description?: string
  type: string
  args?: Record<string, GatsbyGraphQLResolverArgumentConfig>
  resolve: (source: TSource, args: TArgs, context: TContext, info: any) => unknown
}

const layout = {
  type: ImageLayoutType.name,
  description: `The layout for the image.
FIXED: A static image sized, that does not resize according to the screen width
FULL_WIDTH: The image resizes to fit its container. Pass a "sizes" option if it isn't going to be the full width of the screen.
CONSTRAINED: Resizes to fit its container, up to a maximum width, at which point it will remain fixed in size.`,
}
const width = {
  type: `Int`,
  description: `The display width of the generated image for layout = FIXED, and the display width of the largest image for layout = CONSTRAINED.
The actual largest image resolution will be this value multiplied by the largest value in outputPixelDensities
Ignored if layout = FULL_WIDTH.`,
}
const height = {
  type: `Int`,
  description: `If set, the height of the generated image. If omitted, it is calculated from the supplied width, matching the aspect ratio of the source image.`,
}
const aspectRatio = {
  type: `Float`,
  description: `If set along with width or height, this will set the value of the other dimension to match the provided aspect ratio, cropping the image if needed.
If neither width or height is provided, height will be set based on the intrinsic width of the source image.`,
}
const sizes = {
  type: `String`,
  description: `The "sizes" property, passed to the img tag. This describes the display size of the image.
This does not affect the generated images, but is used by the browser to decide which images to download. You can leave this blank for fixed images, or if the responsive image
container will be the full width of the screen. In these cases we will generate an appropriate value.`,
}
const outputPixelDensities = {
  type: `[Float]`,
  description: `A list of image pixel densities to generate for FIXED and CONSTRAINED images. You should rarely need to change this. It will never generate images larger than the source, and will always include a 1x image.
Default is [ 1, 2 ] for fixed images, meaning 1x, 2x, 3x, and [0.25, 0.5, 1, 2] for fluid. In this case, an image with a fluid layout and width = 400 would generate images at 100, 200, 400 and 800px wide.
Ignored for FULL_WIDTH, which uses breakpoints instead.`,
}
const breakpoints = {
  type: `[Int]`,
  description: `Specifies the image widths to generate. You should rarely need to change this. For FIXED and CONSTRAINED images it is better to allow these to be determined automatically,
based on the image size. For FULL_WIDTH images this can be used to override the default, which is determined by the plugin.
It will never generate any images larger than the source.`,
}
const backgroundColor = {
  type: `String`,
  description: `Background color applied to the wrapper, or when "letterboxing" an image to another aspect ratio.`,
}

export function getGatsbyImageResolver<TSource, TContext, TArgs>(
  resolve: GatsbyGraphQLFieldConfig<TSource, TContext, TArgs>["resolve"],
  extraArgs?: Record<string, GatsbyGraphQLResolverArgumentConfig>,
): GatsbyGraphQLFieldConfig<TSource, TContext, TArgs> {
  return {
    type: `GatsbyImageData!`,
    args: {
      layout,
      width,
      height,
      aspectRatio,
      sizes,
      outputPixelDensities,
      breakpoints,
      backgroundColor,
      ...extraArgs,
    },
    resolve,
  }
}

export function getGatsbyImageFieldConfig<TSource, TContext, TArgs>(
  resolve: GatsbyGraphQLFieldConfig<TSource, TContext, TArgs>["resolve"],
  extraArgs?: Record<string, GatsbyGraphQLResolverArgumentConfig>,
): GatsbyGraphQLFieldConfig<TSource, TContext, TArgs> {
  return {
    type: `GatsbyImageData!`,
    args: {
      layout,
      width,
      height,
      aspectRatio,
      placeholder: {
        type: ImagePlaceholderType.name,
        description: `Format of generated placeholder image, displayed while the main image loads.
BLURRED: a blurred, low resolution image, encoded as a base64 data URI.
DOMINANT_COLOR: a solid color, calculated from the dominant color of the image (default).
TRACED_SVG: deprecated. Will use DOMINANT_COLOR.
NONE: no placeholder. Set the argument "backgroundColor" to use a fixed background color.`,
      },
      formats: {
        type: `[${ImageFormatType.name}]`,
        description: `The image formats to generate. Valid values are AUTO (meaning the same format as the source image), JPG, PNG, WEBP and AVIF.
The default value is [AUTO, WEBP], and you should rarely need to change this. Take care if you specify JPG or PNG when you do
not know the formats of the source images, as this could lead to unwanted results such as converting JPEGs to PNGs. Specifying
both PNG and JPG is not supported and will be ignored.`,
        defaultValue: [``, `webp`],
      },
      outputPixelDensities,
      breakpoints,
      sizes,
      backgroundColor,
      ...extraArgs,
    },
    resolve,
  }
}
