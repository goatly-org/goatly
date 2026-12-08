/** the server's gatsby-plugin-image (index.browser.ts is the browser's) */
export { GatsbyImage } from "./gatsby-image.server"
export { Placeholder } from "./placeholder"
export { MainImage } from "./main-image"
export { StaticImage } from "./static-image.server"
export {
  getImage,
  getSrc,
  getSrcSet,
  getImageData,
  withArtDirection,
  type IArtDirectedImage,
  type IGetImageDataArgs,
  type IUrlBuilderArgs,
  type ImageDataLike,
} from "./hooks"
export {
  generateImageData,
  getLowResolutionImageURL,
  type IGatsbyImageHelperArgs,
  type ISharpGatsbyImageArgs,
  type IImage,
  type ImageFormat,
  type Layout,
  type Fit,
} from "./image-utils"
export type { GatsbyImageProps, IGatsbyImageData } from "./types"
export type { IStaticImageProps } from "./static-image.server"
