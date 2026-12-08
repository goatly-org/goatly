import type { FunctionComponent, ReactElement } from "react"
import { GatsbyImage as GatsbyImageServer } from "./gatsby-image.server"
import type { ISharpGatsbyImageArgs } from "./image-utils"
import type { GatsbyImageProps, IGatsbyImageData } from "./types"

export interface IStaticImageProps
  extends Omit<GatsbyImageProps, "image">, Omit<ISharpGatsbyImageArgs, "backgroundColor"> {
  src: string
  filename?: string
}

/** added by the StaticImage transform (src/node/static-image): not to be set by hand */
interface IPrivateProps {
  __imageData?: IGatsbyImageData
  __error?: string
}

export function _getStaticImage(
  GatsbyImage: FunctionComponent<GatsbyImageProps>,
): FunctionComponent<IStaticImageProps & IPrivateProps> {
  return function StaticImage({
    src,
    __imageData: imageData,
    __error,
    // (the image's arguments, not GatsbyImage's props)
    width: _width,
    height: _height,
    aspectRatio: _aspectRatio,
    tracedSVGOptions: _tracedSVGOptions,
    placeholder: _placeholder,
    formats: _formats,
    quality: _quality,
    transformOptions: _transformOptions,
    jpgOptions: _jpgOptions,
    pngOptions: _pngOptions,
    webpOptions: _webpOptions,
    avifOptions: _avifOptions,
    blurredOptions: _blurredOptions,
    breakpoints: _breakpoints,
    outputPixelDensities: _outputPixelDensities,
    layout: _layout,
    filename: _filename,
    ...props
  }): ReactElement | null {
    if (__error) console.warn(__error)
    if (imageData) return <GatsbyImage image={imageData} {...props} />
    console.warn(`Image not loaded`, src)
    if (!__error && process.env.NODE_ENV === `development`) {
      console.warn(
        `Please ensure that "@goatly/image" is included in the plugins array in gatsby-config`,
      )
    }
    return null
  }
}

export const StaticImage: FunctionComponent<IStaticImageProps & IPrivateProps> =
  _getStaticImage(GatsbyImageServer)
StaticImage.displayName = `StaticImage`
