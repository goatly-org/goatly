import type { FunctionComponent } from "react"
import { GatsbyImage as GatsbyImageBrowser } from "./gatsby-image.browser"
import { _getStaticImage, type IStaticImageProps } from "./static-image.server"
import type { IGatsbyImageData } from "./types"

export const StaticImage: FunctionComponent<
  IStaticImageProps & { __imageData?: IGatsbyImageData; __error?: string }
> = _getStaticImage(GatsbyImageBrowser)
StaticImage.displayName = `StaticImage`
