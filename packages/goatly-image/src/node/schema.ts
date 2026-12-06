/**
 * gatsby-transformer-sharp's schema: the ImageSharp type with the same fields, arguments, enums
 * and input types, so its queries (and the fragments) run unchanged
 */
import { generateImageData, type ImageDataArgs } from "./image-data"
import { base64, fixed, fluid, original, queueImageResizing } from "./legacy"
import type { ImageFile, Reporter } from "./processing"
import { ImageFormatType, ImageLayoutType, ImagePlaceholderType } from "./graphql-utils"

const DEFAULT_PNG_COMPRESSION_SPEED = 4
const ATTENTION = 17

const values = (entries: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, { value }]))

export const enumTypes = [
  {
    name: `ImageFormat`,
    values: values({ NO_CHANGE: ``, AUTO: ``, JPG: `jpg`, PNG: `png`, WEBP: `webp`, AVIF: `avif` }),
  },
  {
    name: `ImageLayout`,
    values: values({ FIXED: `fixed`, FULL_WIDTH: `fullWidth`, CONSTRAINED: `constrained` }),
  },
  {
    name: `ImagePlaceholder`,
    values: values({
      DOMINANT_COLOR: `dominantColor`,
      TRACED_SVG: `tracedSVG`,
      BLURRED: `blurred`,
      NONE: `none`,
    }),
  },
  {
    name: `ImageFit`,
    values: values({
      COVER: `cover`,
      CONTAIN: `contain`,
      FILL: `fill`,
      INSIDE: `inside`,
      OUTSIDE: `outside`,
    }),
  },
  {
    // (sharp's gravity and strategy constants)
    name: `ImageCropFocus`,
    values: values({
      CENTER: 0,
      NORTH: 1,
      NORTHEAST: 3,
      EAST: 2,
      SOUTHEAST: 6,
      SOUTH: 4,
      SOUTHWEST: 12,
      WEST: 8,
      NORTHWEST: 9,
      ENTROPY: 16,
      ATTENTION,
    }),
  },
  {
    name: `PotraceTurnPolicy`,
    values: values({
      TURNPOLICY_BLACK: `black`,
      TURNPOLICY_WHITE: `white`,
      TURNPOLICY_LEFT: `left`,
      TURNPOLICY_RIGHT: `right`,
      TURNPOLICY_MINORITY: `minority`,
      TURNPOLICY_MAJORITY: `majority`,
    }),
  },
  // gatsby-plugin-image's, for graphql-utils
  ImageFormatType,
  ImageLayoutType,
  ImagePlaceholderType,
]

export const inputTypes = [
  {
    name: `PNGOptions`,
    fields: {
      quality: `Int`,
      compressionSpeed: { type: `Int`, defaultValue: DEFAULT_PNG_COMPRESSION_SPEED },
    },
  },
  {
    name: `JPGOptions`,
    fields: { quality: `Int`, progressive: { type: `Boolean`, defaultValue: true } },
  },
  {
    name: `BlurredOptions`,
    fields: {
      width: {
        type: `Int`,
        description: `Width of the generated low-res preview. Default is 20px`,
      },
      toFormat: {
        type: `ImageFormat`,
        description: `Force the output format for the low-res preview. Default is to use the same format as the input. You should rarely need to change this`,
      },
    },
  },
  { name: `WebPOptions`, fields: { quality: `Int` } },
  { name: `AVIFOptions`, fields: { quality: `Int`, lossless: `Boolean`, speed: `Int` } },
  { name: `DuotoneGradient`, fields: { highlight: `String!`, shadow: `String!`, opacity: `Int` } },
  {
    name: `Potrace`,
    fields: {
      turnPolicy: `PotraceTurnPolicy`,
      turdSize: `Float`,
      alphaMax: `Float`,
      optCurve: `Boolean`,
      optTolerance: `Float`,
      threshold: `Int`,
      blackOnWhite: `Boolean`,
      color: `String`,
      background: `String`,
    },
  },
  {
    name: `TransformOptions`,
    fields: {
      grayscale: { type: `Boolean`, defaultValue: false },
      duotone: { type: `DuotoneGradient`, defaultValue: false },
      rotate: { type: `Int`, defaultValue: 0 },
      trim: { type: `Float`, defaultValue: false },
      cropFocus: { type: `ImageCropFocus`, defaultValue: ATTENTION },
      fit: { type: `ImageFit`, defaultValue: `cover` },
    },
  },
]

/** the arguments fixed, fluid and resize have in common */
const imageArgs = {
  quality: `Int`,
  jpegQuality: `Int`,
  pngQuality: `Int`,
  webpQuality: `Int`,
  jpegProgressive: { type: `Boolean`, defaultValue: true },
  pngCompressionSpeed: { type: `Int`, defaultValue: DEFAULT_PNG_COMPRESSION_SPEED },
  grayscale: { type: `Boolean`, defaultValue: false },
  duotone: { type: `DuotoneGradient`, defaultValue: false },
  traceSVG: { type: `Potrace`, defaultValue: false },
  toFormat: { type: `ImageFormat`, defaultValue: `` },
  cropFocus: { type: `ImageCropFocus`, defaultValue: ATTENTION },
  fit: { type: `ImageFit`, defaultValue: `cover` },
  background: { type: `String`, defaultValue: `rgba(0,0,0,1)` },
  rotate: { type: `Int`, defaultValue: 0 },
}

export interface SchemaContext {
  pathPrefix: string
  reporter: Reporter
  getNodeAndSavePathDependency: (id: string, path: string) => any
}

const warned = new Set<string>()
function warnOnce(reporter: Reporter, key: string, message: string) {
  if (warned.has(key)) return
  warned.add(key)
  reporter.warn(message)
}

const deprecation = `[gatsby-transformer-sharp] The "fixed" and "fluid" resolvers are now deprecated. Switch to "gatsby-plugin-image" for better performance and a simpler API. See https://gatsby.dev/migrate-images to learn how.`
const tracedSVGRemoval = (field: string, fallback: string) =>
  `"tracedSVG" placeholder field is no longer supported (used in ImageSharp.${field} processing), falling back to "${fallback}". See https://gatsby.dev/tracesvg-removal/`

interface Parent {
  file: ImageFile
  image: any
  fieldArgs: Record<string, any>
}

/** the object types, with their resolvers */
export function objectTypes({ pathPrefix, reporter, getNodeAndSavePathDependency }: SchemaContext) {
  const fileOf = (image: any, context: any): ImageFile =>
    getNodeAndSavePathDependency(image.parent, context.path)
  // srcWebp / srcSetWebp: the same images in WebP (none when they are already), resized once for
  // both fields of a parent, without the base64 placeholder they don't use
  const webpResults = new WeakMap<Parent, ReturnType<typeof fixed | typeof fluid>>()
  const webp =
    (resolver: typeof fixed | typeof fluid, field: "src" | "srcSet") => async (parent: Parent) => {
      const { file, fieldArgs } = parent
      if (file.extension === `webp` || fieldArgs.toFormat === `webp`) return null
      let result = webpResults.get(parent)
      if (!result) {
        result = resolver({
          file,
          args: { ...fieldArgs, pathPrefix, toFormat: `webp`, base64: false },
          reporter,
        })
        webpResults.set(parent, result)
      }
      return (await result)?.[field] ?? null
    }

  return [
    {
      name: `ImageSharpFixed`,
      fields: {
        base64: `String`,
        tracedSVG: {
          type: `String`,
          resolve: (parent: { base64?: string }) => {
            warnOnce(reporter, `fixed`, tracedSVGRemoval(`fixed`, `base64`))
            return parent.base64
          },
        },
        aspectRatio: `Float`,
        width: `Float!`,
        height: `Float!`,
        src: `String!`,
        srcSet: `String!`,
        srcWebp: { type: `String`, resolve: webp(fixed, `src`) },
        srcSetWebp: { type: `String`, resolve: webp(fixed, `srcSet`) },
        originalName: `String`,
      },
    },
    {
      name: `ImageSharpFluid`,
      fields: {
        base64: `String`,
        tracedSVG: {
          type: `String`,
          resolve: (parent: { base64?: string }) => {
            warnOnce(reporter, `fluid`, tracedSVGRemoval(`fluid`, `base64`))
            return parent.base64
          },
        },
        aspectRatio: `Float!`,
        src: `String!`,
        srcSet: `String!`,
        srcWebp: { type: `String`, resolve: webp(fluid, `src`) },
        srcSetWebp: { type: `String`, resolve: webp(fluid, `srcSet`) },
        sizes: `String!`,
        originalImg: `String`,
        originalName: `String`,
        presentationWidth: `Int!`,
        presentationHeight: `Int!`,
      },
    },
    {
      name: `ImageSharpOriginal`,
      fields: { width: `Float`, height: `Float`, src: `String` },
    },
    {
      name: `ImageSharpResize`,
      fields: {
        src: `String`,
        tracedSVG: {
          type: `String`,
          resolve: async (parent: { file: ImageFile }) => {
            warnOnce(reporter, `resize`, tracedSVGRemoval(`resize`, `base64`))
            return (await base64({ file: parent.file, reporter }))?.src
          },
        },
        width: `Int`,
        height: `Int`,
        aspectRatio: `Float`,
        originalName: `String`,
      },
    },
    {
      name: `ImageSharp`,
      interfaces: [`Node`],
      extensions: { infer: true, childOf: { types: [`File`] } },
      fields: {
        fixed: {
          type: `ImageSharpFixed`,
          args: {
            width: `Int`,
            height: `Int`,
            base64Width: `Int`,
            ...imageArgs,
            toFormatBase64: { type: `ImageFormat`, defaultValue: `` },
            trim: { type: `Float`, defaultValue: false },
          },
          resolve: async (image: any, fieldArgs: any, context: any) => {
            warnOnce(reporter, `deprecated`, deprecation)
            const file = fileOf(image, context)
            const args = { ...fieldArgs, pathPrefix }
            const result = await fixed({ file, args, reporter })
            return result && { ...result, fieldArgs: args, image, file }
          },
        },
        fluid: {
          type: `ImageSharpFluid`,
          args: {
            maxWidth: `Int`,
            maxHeight: `Int`,
            base64Width: `Int`,
            ...imageArgs,
            toFormatBase64: { type: `ImageFormat`, defaultValue: `` },
            trim: { type: `Float`, defaultValue: false },
            sizes: { type: `String`, defaultValue: `` },
            srcSetBreakpoints: {
              type: `[Int]`,
              defaultValue: [],
              description: `A list of image widths to be generated. Example: [ 200, 340, 520, 890 ]`,
            },
          },
          resolve: async (image: any, fieldArgs: any, context: any) => {
            warnOnce(reporter, `deprecated`, deprecation)
            const file = fileOf(image, context)
            const args = { ...fieldArgs, pathPrefix }
            const result = await fluid({ file, args, reporter })
            return result && { ...result, fieldArgs: args, image, file }
          },
        },
        gatsbyImageData: {
          type: `GatsbyImageData!`,
          args: gatsbyImageDataArgs,
          resolve: async (image: any, fieldArgs: ImageDataArgs, context: any) => {
            const file = fileOf(image, context)
            return (
              (await generateImageData({ file, args: { ...fieldArgs }, pathPrefix, reporter })) ??
              null
            )
          },
        },
        original: {
          type: `ImageSharpOriginal`,
          resolve: async (image: any, _args: unknown, context: any) =>
            original({ file: fileOf(image, context), pathPrefix, reporter }),
        },
        resize: {
          type: `ImageSharpResize`,
          args: {
            width: `Int`,
            height: `Int`,
            ...imageArgs,
            pngCompressionLevel: { type: `Int`, defaultValue: 9 },
            base64: { type: `Boolean`, defaultValue: false },
            trim: { type: `Float`, defaultValue: 0 },
          },
          resolve: async (image: any, fieldArgs: any, context: any) => {
            const file = fileOf(image, context)
            if (fieldArgs.base64) return base64({ file, reporter })
            const args = { ...fieldArgs, pathPrefix }
            const result = await queueImageResizing({ file, args, reporter })
            return { ...result, image, file, fieldArgs: args }
          },
        },
      },
    },
  ]
}

const gatsbyImageDataArgs = {
  layout: {
    type: `ImageLayout`,
    defaultValue: `constrained`,
    description: `The layout for the image.
FIXED: A static image sized, that does not resize according to the screen width
FULL_WIDTH: The image resizes to fit its container. Pass a "sizes" option if it isn't going to be the full width of the screen.
CONSTRAINED: Resizes to fit its container, up to a maximum width, at which point it will remain fixed in size.`,
  },
  width: {
    type: `Int`,
    description: `The display width of the generated image for layout = FIXED, and the maximum display width of the largest image for layout = CONSTRAINED.
Ignored if layout = FLUID.`,
  },
  height: {
    type: `Int`,
    description: `The display height of the generated image for layout = FIXED, and the maximum display height of the largest image for layout = CONSTRAINED.
The image will be cropped if the aspect ratio does not match the source image. If omitted, it is calculated from the supplied width,
matching the aspect ratio of the source image.`,
  },
  aspectRatio: {
    type: `Float`,
    description: `If set along with width or height, this will set the value of the other dimension to match the provided aspect ratio, cropping the image if needed.
If neither width or height is provided, height will be set based on the intrinsic width of the source image.`,
  },
  placeholder: {
    type: `ImagePlaceholder`,
    description: `Format of generated placeholder image, displayed while the main image loads.
BLURRED: a blurred, low resolution image, encoded as a base64 data URI
DOMINANT_COLOR: a solid color, calculated from the dominant color of the image (default).
TRACED_SVG: deprecated. Will use DOMINANT_COLOR.
NONE: no placeholder. Set "background" to use a fixed background color.`,
  },
  blurredOptions: {
    type: `BlurredOptions`,
    description: `Options for the low-resolution placeholder image. Set placeholder to "BLURRED" to use this`,
  },
  tracedSVGOptions: {
    type: `Potrace`,
    description: `Options for traced placeholder SVGs. You also should set placeholder to "TRACED_SVG".`,
  },
  formats: {
    type: `[ImageFormat]`,
    description: `The image formats to generate. Valid values are "AUTO" (meaning the same format as the source image), "JPG", "PNG", "WEBP" and "AVIF".
The default value is [AUTO, WEBP], and you should rarely need to change this. Take care if you specify JPG or PNG when you do
not know the formats of the source images, as this could lead to unwanted results such as converting JPEGs to PNGs. Specifying
both PNG and JPG is not supported and will be ignored.`,
  },
  outputPixelDensities: {
    type: `[Float]`,
    description: `A list of image pixel densities to generate. It will never generate images larger than the source, and will always include a 1x image.
Default is [ 1, 2 ] for FIXED images, meaning 1x and 2x and [0.25, 0.5, 1, 2] for CONSTRAINED. In this case, an image with a constrained layout
and width = 400 would generate images at 100, 200, 400 and 800px wide. Ignored for FULL_WIDTH images, which use breakpoints instead`,
  },
  breakpoints: {
    type: `[Int]`,
    description: `Specifies the image widths to generate. For FIXED and CONSTRAINED images it is better to allow these to be determined automatically,
based on the image size. For FULL_WIDTH images this can be used to override the default, which is [750, 1080, 1366, 1920].
It will never generate any images larger than the source.`,
  },
  sizes: {
    type: `String`,
    description: `The "sizes" property, passed to the img tag. This describes the display size of the image.
This does not affect the generated images, but is used by the browser to decide which images to download.
You should usually leave this blank, and a suitable value will be calculated. The exception is if a FULL_WIDTH image
does not actually span the full width of the screen, in which case you should pass the correct size here.`,
  },
  quality: {
    type: `Int`,
    description: `The default quality. This is overridden by any format-specific options`,
  },
  jpgOptions: {
    type: `JPGOptions`,
    description: `Options to pass to sharp when generating JPG images.`,
  },
  pngOptions: {
    type: `PNGOptions`,
    description: `Options to pass to sharp when generating PNG images.`,
  },
  webpOptions: {
    type: `WebPOptions`,
    description: `Options to pass to sharp when generating WebP images.`,
  },
  avifOptions: {
    type: `AVIFOptions`,
    description: `Options to pass to sharp when generating AVIF images.`,
  },
  transformOptions: {
    type: `TransformOptions`,
    description: `Options to pass to sharp to control cropping and other image manipulations.`,
  },
  backgroundColor: {
    type: `String`,
    description: `Background color applied to the wrapper. Also passed to sharp to use as a background when "letterboxing" an image to another aspect ratio.`,
  },
}
