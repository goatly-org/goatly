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
