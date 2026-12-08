import { createElement, type FunctionComponent } from "react"
import { getMainProps, getPlaceholderProps, getWrapperProps } from "./hooks"
import { LayoutWrapper } from "./layout-wrapper"
import { MainImage } from "./main-image"
import { Placeholder } from "./placeholder"
import type { GatsbyImageProps, IGatsbyImageData, MainImageProps } from "./types"

const removeNewLines = (str: string): string => str.replace(/\n/g, ``)

/** GatsbyImage on the server: the whole image, which the browser's GatsbyImage keeps */
export const GatsbyImage: FunctionComponent<GatsbyImageProps> = function GatsbyImage({
  as = `div`,
  className,
  class: preactClass,
  style,
  image,
  loading = `lazy`,
  imgClassName,
  imgStyle,
  backgroundColor,
  objectFit,
  objectPosition,
  ...props
}) {
  if (!image) {
    console.warn(`[gatsby-plugin-image] Missing image prop`)
    return null
  }
  if (preactClass) className = preactClass
  imgStyle = { objectFit, objectPosition, backgroundColor, ...imgStyle }
  const {
    width,
    height,
    layout,
    images,
    placeholder,
    backgroundColor: placeholderBackgroundColor,
  } = image
  const {
    style: wStyle,
    className: wClass,
    ...wrapperProps
  } = getWrapperProps(width, height, layout)
  const cleanedImages: IGatsbyImageData["images"] = { fallback: undefined, sources: [] }
  if (images.fallback) {
    cleanedImages.fallback = {
      ...images.fallback,
      srcSet: images.fallback.srcSet ? removeNewLines(images.fallback.srcSet) : undefined,
    }
  }
  if (images.sources) {
    cleanedImages.sources = images.sources.map((source) => ({
      ...source,
      srcSet: removeNewLines(source.srcSet),
    }))
  }
  return createElement(
    as,
    {
      ...wrapperProps,
      style: { ...wStyle, ...style, backgroundColor },
      className: `${wClass}${className ? ` ${className}` : ``}`,
    },
    <LayoutWrapper layout={layout} width={width} height={height}>
      <Placeholder
        {...getPlaceholderProps(
          placeholder,
          false,
          layout,
          width,
          height,
          placeholderBackgroundColor,
          objectFit,
          objectPosition,
        )}
      />
      <MainImage
        data-gatsby-image-ssr=""
        className={imgClassName}
        {...(props as Omit<MainImageProps, "images" | "fallback" | "onError" | "onLoad">)}
        // eager: loading starts at once (without React)
        {...(getMainProps(
          loading === `eager`,
          false,
          cleanedImages,
          loading,
          imgStyle,
        ) as MainImageProps)}
      />
    </LayoutWrapper>,
  )
}

GatsbyImage.displayName = `GatsbyImage`
