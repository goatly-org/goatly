import type { NativeOptions } from "./native"

/**
 * The options of the plugin: those of gatsby-plugin-sharp and gatsby-transformer-sharp (one
 * plugin here replaces both, and gatsby-plugin-image).
 */
export interface PluginOptions {
  /** the width of the base64 placeholders of fixed / fluid images (20) */
  base64Width: number
  /** the format of those placeholders: png, jpg or webp (the image's own by default) */
  forceBase64Format: string
  /** MozJPEG's settings for JPEGs, when libvips was built with MozJPEG */
  useMozJpeg: boolean
  stripMetadata: boolean
  defaultQuality: number
  /** how sensitive to invalid images the loader is */
  failOn: "none" | "truncated" | "error" | "warning"
  /** default arguments of gatsbyImageData and StaticImage */
  defaults?: Record<string, unknown>
  /** warn about childImageSharp on files that aren't images (gatsby-transformer-sharp) */
  checkSupportedExtensions: boolean
}

export const defaultPluginOptions: PluginOptions = {
  base64Width: 20,
  forceBase64Format: ``,
  useMozJpeg: process.env.GATSBY_JPEG_ENCODER === `MOZJPEG`,
  stripMetadata: true,
  defaultQuality: 50,
  failOn: `warning`,
  checkSupportedExtensions: true,
}

/** plugin options as given in gatsby-config (and filled in by the schema) */
export function normalizeOptions(given: Record<string, any> = {}): PluginOptions {
  const options: PluginOptions = { ...defaultPluginOptions }
  for (const key of Object.keys(defaultPluginOptions) as Array<keyof PluginOptions>) {
    if (given[key] !== undefined) (options as any)[key] = given[key]
  }
  if (given.defaults && typeof given.defaults === `object`) options.defaults = given.defaults
  // (deprecated in gatsby-plugin-sharp: failOnError: false is failOn: none)
  if (given.failOnError === false && given.failOn === undefined) options.failOn = `none`
  return options
}

/** what the addon needs of them */
export function nativeOptions(options: PluginOptions): NativeOptions {
  return {
    failOn: options.failOn,
    stripMetadata: options.stripMetadata,
    mozjpeg: options.useMozJpeg,
  }
}

/** a key–value cache: Gatsby's plugin cache, or the bundler's FileCache */
export interface CacheLike {
  get(key: string): Promise<any>
  set(key: string, value: unknown): Promise<unknown>
}

export interface PluginState {
  options: PluginOptions
  /** the actions of the plugin (createJobV2), from onPluginInit */
  actions?: { createJobV2?: (job: any) => Promise<unknown> }
  /** the plugin's cache (metadata, base64 placeholders, lazy images) */
  cache?: CacheLike
  /** the site's public/ */
  publicDir?: string
  /** develop: the images processed when requested */
  lazy?: { register(job: import("./processing").ImageJob): void }
}

const KEY = Symbol.for(`@goatly/image`)

/**
 * State of the process, shared by the copies of these modules that may be loaded (goatly bundles
 * a plugin's API files on their own when they aren't in node_modules, e.g. in a workspace)
 */
export function state(): PluginState {
  const global = globalThis as unknown as Record<symbol, PluginState | undefined>
  return (global[KEY] ??= { options: { ...defaultPluginOptions } })
}

export function getPluginOptions(): PluginOptions {
  return state().options
}

export function setPluginOptions(given: Record<string, any> | undefined): PluginOptions {
  return (state().options = normalizeOptions(given))
}

/** gatsby-plugin-sharp's defaults of the transform arguments */
export const generalArgs = {
  quality: 50,
  jpegQuality: undefined as number | undefined,
  pngQuality: undefined as number | undefined,
  webpQuality: undefined as number | undefined,
  jpegProgressive: true,
  pngCompressionLevel: 9,
  pngCompressionSpeed: 4,
  base64: true,
  grayscale: false,
  duotone: undefined as Duotone | undefined,
  pathPrefix: ``,
  toFormat: ``,
  toFormatBase64: ``,
  rotate: 0,
}

export interface Duotone {
  highlight: string
  shadow: string
  opacity?: number
}

/** the arguments of one image (one size, one format) */
export interface TransformArgs {
  width?: number
  height?: number
  maxWidth?: number
  maxHeight?: number
  cropFocus?: number | string
  toFormat?: string
  toFormatBase64?: string
  quality?: number
  jpegQuality?: number
  pngQuality?: number
  webpQuality?: number
  jpegProgressive?: boolean
  pngCompressionLevel?: number
  pngCompressionSpeed?: number
  grayscale?: boolean
  duotone?: Duotone | null | false
  rotate?: number
  trim?: number | boolean
  fit?: string
  background?: string
  lossless?: boolean
  speed?: number
  pathPrefix?: string
  base64?: boolean
  base64Width?: number
  sizes?: string
  srcSetBreakpoints?: number[]
  [key: string]: unknown
}

/** keeps only the set (truthy) arguments of an image, as gatsby-plugin-sharp's createTransformObject */
export function createTransformObject(args: TransformArgs): TransformArgs {
  const options: TransformArgs = {
    height: args.height,
    width: args.width,
    cropFocus: args.cropFocus,
    toFormat: args.toFormat,
    pngCompressionLevel: args.pngCompressionLevel || generalArgs.pngCompressionLevel,
    quality: args.quality,
    jpegQuality: args.jpegQuality,
    pngQuality: args.pngQuality,
    webpQuality: args.webpQuality,
    jpegProgressive: args.jpegProgressive || generalArgs.jpegProgressive,
    grayscale: args.grayscale || generalArgs.grayscale,
    rotate: args.rotate,
    trim: args.trim ? args.trim : undefined,
    duotone: args.duotone ? args.duotone : null,
    fit: args.fit,
    background: args.background,
    // (AVIF's; gatsby-plugin-sharp drops them)
    lossless: args.lossless,
    speed: args.speed,
  }
  return Object.fromEntries(Object.entries(options).filter(([, v]) => v)) as TransformArgs
}

/** gatsbyImageData's arguments with the plugin's `defaults` (arrays are replaced, not merged) */
export function mergeDefaults<T extends Record<string, any>>(args: T): T {
  const defaults = getPluginOptions().defaults
  return defaults ? (mergeWith(defaults, args) as T) : args
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === `object` && !Array.isArray(value)
}

export function mergeWith(
  base: Record<string, any>,
  over: Record<string, any>,
): Record<string, any> {
  const out: Record<string, any> = { ...base }
  for (const [key, value] of Object.entries(over)) {
    if (value === undefined) continue
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? mergeWith(out[key], value) : value
  }
  return out
}

/**
 * Fills in the defaults of the transform arguments and checks them (gatsby-plugin-sharp's
 * healOptions)
 */
export function healOptions(
  { defaultQuality: quality, base64Width }: Pick<PluginOptions, "defaultQuality" | "base64Width">,
  args: TransformArgs,
  fileExtension = ``,
  defaultArgs: Partial<TransformArgs> = {},
): TransformArgs & { quality: number; toFormat: string } {
  // (lodash's defaults: args first, then the plugin's quality, defaultArgs and generalArgs)
  const options: Record<string, any> = { ...generalArgs }
  for (const source of [defaultArgs, { quality }, args]) {
    for (const [key, value] of Object.entries(source)) if (value !== undefined) options[key] = value
  }
  options.quality = parseInt(options.quality, 10)
  options.pngCompressionLevel = parseInt(options.pngCompressionLevel, 10)
  options.pngCompressionSpeed = parseInt(options.pngCompressionSpeed, 10)
  options.toFormat = String(options.toFormat ?? ``).toLowerCase()
  options.toFormatBase64 = options.toFormatBase64?.toLowerCase()
  options.base64Width = options.base64Width || base64Width
  if (options.toFormat === ``) {
    if (!fileExtension) {
      throw new Error(`toFormat seems to be empty, we need a fileExtension to set it.`)
    }
    options.toFormat = fileExtension.toLowerCase()
    if (fileExtension === `jpeg`) options.toFormat = `jpg`
  }
  if (options.width === undefined && options.height === undefined) options.width = 400
  if (options.width !== undefined) options.width = parseInt(options.width, 10)
  if (options.height !== undefined) options.height = parseInt(options.height, 10)
  if (options.maxWidth === undefined && options.maxHeight === undefined) {
    options.maxWidth = 800
  } else if (options.maxWidth !== undefined) {
    options.maxWidth = parseInt(options.maxWidth, 10)
  } else if (options.maxHeight !== undefined) {
    options.maxHeight = parseInt(options.maxHeight, 10)
  }
  for (const prop of [`width`, `height`, `maxWidth`, `maxHeight`]) {
    if (typeof options[prop] !== `undefined` && options[prop] < 1) {
      throw new Error(
        `${prop} has to be a positive int larger than zero (> 0), now it's ${options[prop]}`,
      )
    }
  }
  return options as TransformArgs & { quality: number; toFormat: string }
}
