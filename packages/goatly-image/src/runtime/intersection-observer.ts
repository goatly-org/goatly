let intersectionObserver: IntersectionObserver | undefined

export type Unobserver = () => void

const ioEntryMap = new WeakMap<Element, () => void>()

// Chrome's thresholds for native lazy loading:
// https://web.dev/browser-level-image-lazy-loading/#distance-from-viewport-thresholds
const FAST_CONNECTION_THRESHOLD = `1250px`
const SLOW_CONNECTION_THRESHOLD = `2500px`

/** for browsers without native lazy loading */
export function createIntersectionObserver(
  callback: () => void,
): (element: HTMLElement) => Unobserver {
  const nav = navigator as Navigator & Record<string, any>
  const connection = nav.connection || nav.mozConnection || nav.webkitConnection
  if (!(`IntersectionObserver` in window)) {
    return function observe(): Unobserver {
      callback()
      return function unobserve(): void {}
    }
  }
  intersectionObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        ioEntryMap.get(entry.target)?.()
        ioEntryMap.delete(entry.target)
      }
    },
    {
      rootMargin:
        connection?.effectiveType === `4g` && !connection?.saveData
          ? FAST_CONNECTION_THRESHOLD
          : SLOW_CONNECTION_THRESHOLD,
    },
  )
  const observer = intersectionObserver
  return function observe(element: HTMLElement): Unobserver {
    ioEntryMap.set(element, callback)
    observer.observe(element)
    return function unobserve(): void {
      ioEntryMap.delete(element)
      observer.unobserve(element)
    }
  }
}
