import {
  createElement,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type FunctionComponent,
} from "react"
import { gatsbyImageIsInstalled, getWrapperProps, hasNativeLazyLoadSupport } from "./hooks"
import { getSizer } from "./layout-wrapper"
import type { GatsbyImageProps } from "./types"

type LazyHydrate = typeof import("./lazy-hydrate")

/** the images loaded already (by their data): shown without a transition */
const imageCache = new Set<string>()
let lazyHydrate: Promise<LazyHydrate> | undefined
let renderImage: LazyHydrate["renderImageToString"] | undefined

/**
 * GatsbyImage in the browser: the wrapper is React's, what is in it is not (React keeps the
 * server's HTML when it hydrates, and lazy-hydrate.ts renders the image after that)
 */
const GatsbyImageHydrator: FunctionComponent<GatsbyImageProps> = function GatsbyImageHydrator({
  as = `div`,
  image,
  style,
  backgroundColor,
  className,
  class: preactClass,
  onStartLoad,
  onLoad,
  onError,
  ...props
}) {
  const { width, height, layout } = image
  const {
    style: wStyle,
    className: wClass,
    ...wrapperProps
  } = getWrapperProps(width, height, layout)
  const root = useRef<HTMLElement>(null)
  const cacheKey = useMemo(() => JSON.stringify(image.images), [image.images])
  // (Preact's class)
  if (preactClass) className = preactClass
  const sizer = getSizer(layout, width, height)
  // (one object per sizer: React 19 sets innerHTML again for a new one,
  // https://github.com/facebook/react/issues/31660)
  const dangerouslySetInnerHTML = useMemo(() => ({ __html: sizer }), [sizer])

  useEffect(() => {
    lazyHydrate ??= import(`./lazy-hydrate`).then((module) => {
      renderImage = module.renderImageToString
      return module
    })
    const current = root.current
    if (!current) return
    // a server-rendered image: the browser loads it itself (see layout-wrapper), the events are
    // fired here
    const ssrImage = current.querySelector(`[data-gatsby-image-ssr]`) as HTMLImageElement | null
    if (ssrImage && hasNativeLazyLoadSupport()) {
      if (ssrImage.complete) {
        onStartLoad?.({ wasCached: true })
        onLoad?.({ wasCached: true })
        // (later: gatsby-ssr's script handles it until then)
        setTimeout(() => ssrImage.removeAttribute(`data-gatsby-image-ssr`), 0)
      } else {
        onStartLoad?.({ wasCached: true })
        ssrImage.addEventListener(`load`, function onLoadListener() {
          ssrImage.removeEventListener(`load`, onLoadListener)
          onLoad?.({ wasCached: true })
          setTimeout(() => ssrImage.removeAttribute(`data-gatsby-image-ssr`), 0)
        })
      }
      imageCache.add(cacheKey)
      return
    }
    if (renderImage && imageCache.has(cacheKey)) return
    let animationFrame: number | undefined
    let cleanup: (() => void) | undefined
    let cancelled = false
    void lazyHydrate.then(({ renderImageToString, swapPlaceholderImage }) => {
      if (cancelled || !root.current) return
      root.current.innerHTML = renderImageToString({
        isLoading: true,
        isLoaded: imageCache.has(cacheKey),
        image,
        ...props,
      })
      if (!imageCache.has(cacheKey)) {
        animationFrame = requestAnimationFrame(() => {
          if (root.current) {
            cleanup = swapPlaceholderImage(
              root.current,
              cacheKey,
              imageCache,
              onStartLoad,
              onLoad,
              onError,
            )
          }
        })
      }
    })
    return (): void => {
      cancelled = true
      if (animationFrame !== undefined) cancelAnimationFrame(animationFrame)
      cleanup?.()
    }
  }, [image])

  // before the DOM is committed: an image loaded before is shown at once
  useLayoutEffect(() => {
    if (imageCache.has(cacheKey) && renderImage && root.current) {
      root.current.innerHTML = renderImage({
        isLoading: true,
        isLoaded: true,
        image,
        ...props,
      })
      onStartLoad?.({ wasCached: true })
      onLoad?.({ wasCached: true })
    }
  }, [image])

  const Wrapper = as
  // (the same props every time: React keeps the element)
  return (
    <Wrapper
      {...wrapperProps}
      style={{ ...wStyle, ...style, backgroundColor }}
      className={`${wClass}${className ? ` ${className}` : ``}`}
      ref={root}
      dangerouslySetInnerHTML={dangerouslySetInnerHTML}
      suppressHydrationWarning
    />
  )
}

export const GatsbyImage: FunctionComponent<GatsbyImageProps> = memo(function GatsbyImage(props) {
  if (!props.image) {
    if (process.env.NODE_ENV === `development`)
      console.warn(`[gatsby-plugin-image] Missing image prop`)
    return null
  }
  if (!gatsbyImageIsInstalled() && process.env.NODE_ENV === `development`) {
    console.warn(
      `[gatsby-plugin-image] You're missing out on some cool performance features. Please add "@goatly/image" to the plugins in gatsby-config`,
    )
  }
  return createElement(GatsbyImageHydrator, props)
})

GatsbyImage.displayName = `GatsbyImage`
