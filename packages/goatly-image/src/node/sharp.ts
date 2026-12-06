/**
 * gatsby-plugin-sharp's programmatic API, for plugins that process images themselves (e.g. a
 * remark plugin): the same functions and results, without sharp. The plugin's options and
 * actions are those of @goatly/image in gatsby-config (set in onPluginInit).
 */
import fs from "node:fs"
import { generateImageData as generate, type GenerateImageDataOptions } from "./image-data"
import { base64, fixed, fluid, queueImageResizing } from "./legacy"
import { getPluginOptions, setPluginOptions } from "./options"
import { getImageMetadata, type ImageFile, type Reporter } from "./processing"

export { fixed, fluid, base64, queueImageResizing, getPluginOptions, setPluginOptions }
export { queueImageResizing as resize, fixed as resolutions, fluid as sizes }

export function generateImageData(options: GenerateImageDataOptions) {
  return generate(options)
}

/** the size (EXIF orientation applied) and format of an image */
export async function getImageSizeAsync(
  file: ImageFile,
): Promise<{ width: number; height: number; type: string }> {
  const { width, height, format } = await getImageMetadata(file)
  return { width, height, type: format === `jpeg` ? `jpg` : format }
}

/** the dominant colour of an image, as #rrggbb */
export async function getDominantColor(absolutePath: string): Promise<string> {
  const stat = await fs.promises.stat(absolutePath)
  const file: ImageFile = {
    absolutePath,
    name: ``,
    extension: ``,
    base: ``,
    internal: { contentDigest: `${absolutePath}:${stat.size}:${stat.mtimeMs}` },
  }
  return (await getImageMetadata(file, true)).dominantColor ?? `rgba(0,0,0,0.5)`
}

let warnedTraceSVG = false

/** traced SVGs are gone (as in gatsby-plugin-sharp 5): the base64 placeholder instead */
export async function traceSVG(args: { file: ImageFile; args?: any; reporter?: Reporter }) {
  if (!warnedTraceSVG) {
    warnedTraceSVG = true
    console.warn(
      `traceSVG placeholder generation is no longer supported, falling back to blurred. See https://gatsby.dev/tracesvg-removal/`,
    )
  }
  return (await base64(args))?.src
}
