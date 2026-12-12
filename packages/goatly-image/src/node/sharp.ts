/**
 * gatsby-plugin-sharp's programmatic API, for plugins that process images themselves (e.g. a
 * remark plugin): the same functions and results, without sharp. The plugin's options and
 * actions are those of @goatly/image in gatsby-config (set in onPluginInit).
 */
import fs from "node:fs"
import { generateImageData } from "./image-data"
import { base64, fixed, fluid, queueImageResizing } from "./legacy"
import { getPluginOptions, setPluginOptions } from "./options"
import { loadNative } from "./native"
import { getImageMetadata, reportError, type ImageFile, type Reporter } from "./processing"

export { fixed, fluid, base64, queueImageResizing, generateImageData }
export { getPluginOptions, setPluginOptions }
export { queueImageResizing as resize, fixed as resolutions, fluid as sizes }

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

/**
 * Whether the image has transparent pixels (gatsby-remark-images' `disableBgImageOnAlpha`), or
 * null when it can't be read (reported, as gatsby-plugin-sharp does)
 */
export async function stats({
  file,
  reporter,
}: {
  file: ImageFile
  reporter?: Reporter
}): Promise<{ isTransparent: boolean } | null> {
  try {
    const { opaque } = await loadNative().metadata(file.absolutePath, {
      failOn: getPluginOptions().failOn,
      opaque: true,
    })
    return { isTransparent: !opaque }
  } catch (err) {
    reportError(`Failed to get stats for image ${file.absolutePath}`, err, reporter)
    return null
  }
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
