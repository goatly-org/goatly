/**
 * gatsby-plugin-sharp/plugin-options, for plugins that read the image options themselves (e.g.
 * gatsby-source-contentful): those of @goatly/image in gatsby-config
 */
import type { PluginOptions, TransformArgs } from "./sharp"

export type { PluginOptions, TransformArgs }
export declare function getPluginOptions(): PluginOptions
export declare function setPluginOptions(options: Record<string, any> | undefined): PluginOptions
export declare function getPluginOptionsDefaults(): PluginOptions
export declare function createTransformObject(args: TransformArgs): TransformArgs
/** gatsbyImageData's arguments with the plugin's `defaults` (arrays are replaced, not merged) */
export declare function mergeDefaults<T extends Record<string, any>>(args: T): T
/** `args` over `defaults` (arrays are replaced, not merged) */
export declare function doMergeDefaults<T extends Record<string, any>>(
  args: T,
  defaults?: Record<string, any>,
): T
export declare function healOptions(
  pluginOptions: Pick<PluginOptions, "defaultQuality" | "base64Width">,
  args: TransformArgs,
  fileExtension?: string,
  defaultArgs?: Partial<TransformArgs>,
): TransformArgs & { quality: number; toFormat: string }
export declare function removeDefaultValues(
  args: TransformArgs,
  pluginOptions: Pick<PluginOptions, "defaultQuality">,
): TransformArgs
