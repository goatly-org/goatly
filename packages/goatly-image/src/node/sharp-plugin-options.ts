/**
 * gatsby-plugin-sharp/plugin-options, for plugins that read the image options themselves (e.g.
 * gatsby-source-contentful): those of @goatly/image in gatsby-config
 */
import {
  createTransformObject,
  defaultPluginOptions,
  generalArgs,
  getPluginOptions,
  healOptions,
  mergeDefaults,
  mergeWith,
  setPluginOptions,
  type PluginOptions,
  type TransformArgs,
} from "./options"

export { createTransformObject, getPluginOptions, healOptions, mergeDefaults, setPluginOptions }

export function getPluginOptionsDefaults(): PluginOptions {
  return { ...defaultPluginOptions }
}

/** `args` over `defaults` (arrays are replaced, not merged) */
export function doMergeDefaults<T extends Record<string, any>>(
  args: T,
  defaults?: Record<string, any>,
): T {
  return defaults ? (mergeWith(defaults, args) as T) : args
}

/** the transform arguments without the default values (the smallest arguments) */
export function removeDefaultValues(
  args: TransformArgs,
  pluginOptions: Pick<PluginOptions, "defaultQuality">,
): TransformArgs {
  const options: TransformArgs = {
    height: args.height,
    width: args.width,
    cropFocus: args.cropFocus,
    toFormat: args.toFormat,
    pngCompressionLevel:
      args.pngCompressionLevel !== generalArgs.pngCompressionLevel
        ? args.pngCompressionLevel
        : undefined,
    quality: args.quality !== pluginOptions.defaultQuality ? args.quality : undefined,
    jpegQuality: args.jpegQuality,
    pngQuality: args.pngQuality,
    webpQuality: args.webpQuality,
    jpegProgressive:
      args.jpegProgressive !== generalArgs.jpegProgressive ? args.jpegProgressive : undefined,
    grayscale: args.grayscale !== generalArgs.grayscale ? args.grayscale : undefined,
    rotate: args.rotate !== generalArgs.rotate ? args.rotate : undefined,
    trim: args.trim ? args.trim : undefined,
    duotone: args.duotone || undefined,
    fit: args.fit,
    background: args.background,
  }
  return Object.fromEntries(Object.entries(options).filter(([, v]) => v != null)) as TransformArgs
}
