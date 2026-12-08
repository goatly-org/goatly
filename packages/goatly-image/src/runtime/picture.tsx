import type { FunctionComponent, ImgHTMLAttributes } from "react"
import type { PictureProps } from "./types"

type ImageProps = ImgHTMLAttributes<HTMLImageElement> & {
  src: string
  alt: string
  shouldLoad: boolean
}

/** before it should load, its src and srcset are data-src and data-srcset (see layout-wrapper) */
const Image: FunctionComponent<ImageProps> = function Image({
  src,
  srcSet,
  loading,
  alt = ``,
  shouldLoad,
  ...props
}) {
  return (
    <img
      {...props}
      decoding="async"
      loading={loading}
      src={shouldLoad ? src : undefined}
      data-src={!shouldLoad ? src : undefined}
      srcSet={shouldLoad ? srcSet : undefined}
      data-srcset={!shouldLoad ? srcSet : undefined}
      alt={alt}
    />
  )
}

export const Picture: FunctionComponent<PictureProps> = function Picture({
  fallback,
  sources = [],
  shouldLoad = true,
  ...props
}) {
  const sizes = props.sizes || fallback?.sizes
  const fallbackImage = (
    <Image {...props} {...(fallback as { src: string })} sizes={sizes} shouldLoad={shouldLoad} />
  )
  if (!sources.length) return fallbackImage
  return (
    <picture>
      {sources.map(({ media, srcSet, type }) => (
        <source
          key={`${media}-${type}-${srcSet}`}
          type={type}
          media={media}
          srcSet={shouldLoad ? srcSet : undefined}
          data-srcset={!shouldLoad ? srcSet : undefined}
          sizes={sizes}
        />
      ))}
      {fallbackImage}
    </picture>
  )
}

Picture.displayName = `Picture`
