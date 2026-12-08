/**
 * The browser's GatsbyImage renders the image itself (as HTML, see html.ts), outside React: the
 * placeholder until the main image has loaded, then the main image. Loaded on demand.
 */
import { getMainProps, getPlaceholderProps, hasNativeLazyLoadSupport } from "./hooks"
import { element } from "./html"
import { createIntersectionObserver } from "./intersection-observer"
import { getSizer } from "./layout-wrapper"
import type { GatsbyImageProps, PictureProps, PlaceholderProps } from "./types"

type LazyHydrateProps = Omit<GatsbyImageProps, "as" | "style" | "className"> & {
  isLoading: boolean
  isLoaded: boolean
}

function imageHtml({
  src,
  srcSet,
  loading,
  alt = ``,
  shouldLoad,
  ...props
}: Record<string, any> & { shouldLoad: boolean }): string {
  return element(`img`, {
    ...props,
    decoding: `async`,
    loading,
    src: shouldLoad ? src : undefined,
    "data-src": !shouldLoad ? src : undefined,
    srcSet: shouldLoad ? srcSet : undefined,
    "data-srcset": !shouldLoad ? srcSet : undefined,
    alt,
  })
}

function pictureHtml({
  fallback,
  sources = [],
  shouldLoad = true,
  ...props
}: PictureProps): string {
  const sizes = props.sizes || fallback?.sizes
  const fallbackImage = imageHtml({ ...props, ...fallback, sizes, shouldLoad })
  if (!sources.length) return fallbackImage
  return element(
    `picture`,
    {},
    ...sources.map(({ media, srcSet, type }) =>
      element(`source`, {
        type,
        media,
        srcSet: shouldLoad ? srcSet : undefined,
        "data-srcset": !shouldLoad ? srcSet : undefined,
        sizes,
      }),
    ),
    fallbackImage,
  )
}

function placeholderHtml({ fallback, ...props }: PlaceholderProps): string {
  if (fallback) {
    return pictureHtml({ ...props, fallback: { src: fallback }, "aria-hidden": true, alt: `` })
  }
  return element(`div`, props as Record<string, unknown>)
}

function mainImageHtml(props: PictureProps): string {
  return pictureHtml(props) + element(`noscript`, {}, pictureHtml({ ...props, shouldLoad: true }))
}

export function renderImageToString({
  image,
  loading = `lazy`,
  isLoading,
  isLoaded,
  imgClassName,
  imgStyle = {},
  objectPosition,
  backgroundColor,
  objectFit = `cover`,
  ...props
}: LazyHydrateProps): string {
  const {
    width,
    height,
    layout,
    images,
    placeholder,
    backgroundColor: wrapperBackgroundColor,
  } = image
  imgStyle = { objectFit, objectPosition, backgroundColor, ...imgStyle }
  return (
    getSizer(layout, width, height) +
    placeholderHtml(
      getPlaceholderProps(
        placeholder,
        isLoaded,
        layout,
        width,
        height,
        wrapperBackgroundColor,
        objectFit,
        objectPosition,
      ),
    ) +
    mainImageHtml({
      ...(props as unknown as PictureProps),
      width,
      height,
      className: imgClassName,
      ...(getMainProps(isLoading, isLoaded, images, loading, imgStyle) as PictureProps),
    })
  )
}

function toggleLoaded(mainImage: HTMLElement, placeholderImage: HTMLElement | null): void {
  mainImage.style.opacity = `1`
  if (placeholderImage) placeholderImage.style.opacity = `0`
}

function startLoading(
  element: HTMLElement,
  cacheKey: string,
  imageCache: Set<string>,
  onStartLoad: GatsbyImageProps["onStartLoad"],
  onLoad: GatsbyImageProps["onLoad"],
  onError: GatsbyImageProps["onError"],
): () => void {
  const mainImage = element.querySelector(`[data-main-image]`) as HTMLImageElement | null
  const placeholderImage = element.querySelector<HTMLElement>(`[data-placeholder-image]`)
  if (!mainImage) return () => {}
  const isCached = imageCache.has(cacheKey)

  function onImageLoaded(this: HTMLImageElement, e: { currentTarget: EventTarget | null }): void {
    this.removeEventListener(`load`, onImageLoaded)
    const target = e.currentTarget as HTMLImageElement
    const img = new Image()
    img.src = target.currentSrc
    if (img.decode) {
      // (decoded first, for the transition)
      img
        .decode()
        .then(() => {
          toggleLoaded(this, placeholderImage)
          onLoad?.({ wasCached: isCached })
        })
        .catch((error) => {
          toggleLoaded(this, placeholderImage)
          onError?.(error)
        })
    } else {
      toggleLoaded(this, placeholderImage)
      onLoad?.({ wasCached: isCached })
    }
  }

  mainImage.addEventListener(`load`, onImageLoaded)
  onStartLoad?.({ wasCached: isCached })
  for (const child of Array.from(mainImage.parentElement!.children)) {
    const src = child.getAttribute(`data-src`)
    const srcSet = child.getAttribute(`data-srcset`)
    if (src) {
      child.removeAttribute(`data-src`)
      child.setAttribute(`src`, src)
    }
    if (srcSet) {
      child.removeAttribute(`data-srcset`)
      child.setAttribute(`srcset`, srcSet)
    }
  }
  imageCache.add(cacheKey)
  // (load doesn't always fire, e.g. for a 304)
  if (mainImage.complete) onImageLoaded.call(mainImage, { currentTarget: mainImage })
  return (): void => mainImage.removeEventListener(`load`, onImageLoaded)
}

export function swapPlaceholderImage(
  element: HTMLElement,
  cacheKey: string,
  imageCache: Set<string>,
  onStartLoad: GatsbyImageProps["onStartLoad"],
  onLoad: GatsbyImageProps["onLoad"],
  onError: GatsbyImageProps["onError"],
): () => void {
  if (!hasNativeLazyLoadSupport()) {
    let cleanup: (() => void) | undefined
    const io = createIntersectionObserver(() => {
      cleanup = startLoading(element, cacheKey, imageCache, onStartLoad, onLoad, onError)
    })
    const unobserve = io(element)
    return (): void => {
      cleanup?.()
      unobserve()
    }
  }
  return startLoading(element, cacheKey, imageCache, onStartLoad, onLoad, onError)
}
