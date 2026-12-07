import { useEffect } from "react"

const OPTIONS: IntersectionObserverInit = { rootMargin: "0px 0px -12% 0px", threshold: 0.2 }

/**
 * Calls `enter(true)` once, when the element scrolls into view. Before that, `prepare` can put the
 * element into the state its entrance starts from.
 *
 * Nothing is animated (`enter(false)` right away, `prepare` is not called) with reduced motion and
 * for an element that is in view already or above it (a reload halfway down the page): the markup
 * is the final state, so it just stays.
 */
export function whenInView(
  element: Element,
  enter: (animate: boolean) => void,
  prepare?: () => void,
): () => void {
  if (
    typeof IntersectionObserver === "undefined" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    element.getBoundingClientRect().top < window.innerHeight
  ) {
    enter(false)
    return () => {}
  }
  prepare?.()
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      observer.disconnect()
      enter(true)
    }
  }, OPTIONS)
  observer.observe(element)
  return () => observer.disconnect()
}

/** slow at both ends: for a number whose start and end should both be readable */
export const easeInOut = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2)
/** fast at first, settles on the end */
export const easeOut = (t: number) => 1 - (1 - t) ** 4

/**
 * A timeline that plays once: `paint(progress)` on every frame, with progress from 0 to 1, when
 * the element scrolls into view, and `paint(0)` before that. It starts with the entrance of the
 * `[data-reveal]` element around it (the same element is observed), so a number never counts
 * inside a tile that is still hidden.
 *
 * `paint` is not called at all when nothing is animated (see whenInView): the markup is the end.
 */
export function playInView(
  element: Element,
  { duration, delay = 0 }: { duration: number; delay?: number },
  paint: (progress: number) => void,
): () => void {
  let frame = 0
  const stop = whenInView(
    element.closest("[data-reveal]") ?? element,
    (animate) => {
      if (!animate) return
      const start = performance.now() + delay
      const tick = (now: number) => {
        const progress = Math.min(1, Math.max(0, (now - start) / duration))
        paint(progress)
        if (progress < 1) frame = requestAnimationFrame(tick)
      }
      frame = requestAnimationFrame(tick)
    },
    () => paint(0),
  )
  return () => {
    stop()
    cancelAnimationFrame(frame)
  }
}

/**
 * Entrance animations of `[data-reveal]` elements (global.css): the server-rendered markup is the
 * final state. Elements below the screen are set to "pending" (the state the entrance starts from)
 * and to "in" once they scroll into view. Without JavaScript nothing is ever hidden.
 */
export function useReveal(pathname: string) {
  useEffect(() => {
    const cleanups: Array<() => void> = []
    for (const element of document.querySelectorAll("[data-reveal]")) {
      if (element.getAttribute("data-reveal") === "in") continue
      cleanups.push(
        whenInView(
          element,
          (animate) => {
            if (animate) element.setAttribute("data-reveal", "in")
          },
          () => element.setAttribute("data-reveal", "pending"),
        ),
      )
    }
    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  }, [pathname])
}
