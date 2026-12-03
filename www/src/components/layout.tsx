import { useEffect, type ReactNode } from "react"
import { Link } from "goatly"
import { Wordmark } from "./wordmark"

export const GITHUB = "https://github.com/goatly-org/goatly"

export const link =
  "underline underline-offset-3 hover:decoration-hat focus-visible:outline-2 focus-visible:outline-hat"

/**
 * Scroll distance (px) over which the hero goat climbs into its hole and the header goat out. The
 * homepage hero stays pinned for this distance.
 */
export const CLIMB_DISTANCE = 640

/** height of the fixed header (pt-17) */
export const HEADER_HEIGHT = "4.25rem"

/**
 * Sets `--climb` on the root element: 0 at the top of the page, 1 once the page is scrolled by
 * CLIMB_DISTANCE (or to its end, if it is shorter). With reduced motion it jumps from 0 to 1 halfway.
 */
function useClimbProgress(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return
    const root = document.documentElement
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)")
    let frame = 0
    const update = () => {
      frame = 0
      const distance = Math.min(CLIMB_DISTANCE, root.scrollHeight - window.innerHeight)
      let progress = distance > 0 ? Math.min(1, Math.max(0, window.scrollY / distance)) : 0
      if (reduceMotion.matches) progress = progress < 0.5 ? 0 : 1
      root.style.setProperty("--climb", progress.toFixed(4))
    }
    const schedule = () => {
      frame ||= requestAnimationFrame(update)
    }
    update()
    window.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule)
    reduceMotion.addEventListener("change", schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
      reduceMotion.removeEventListener("change", schedule)
      root.style.removeProperty("--climb")
    }
  }, [enabled])
}

export default function Layout({ children, pathname }: { children: ReactNode; pathname: string }) {
  // the homepage has the big goat, which climbs into the header while scrolling
  const isHome = pathname === "/"
  useClimbProgress(isHome)
  return (
    <>
      <header className="fixed inset-x-0 top-0 z-10 bg-cream/85 backdrop-blur dark:bg-charcoal/85">
        <nav className="mx-auto grid max-w-5xl grid-cols-[1fr_auto_1fr] items-center gap-6 px-6 py-4">
          <div className="flex items-center gap-6" />
          <Link
            to="/"
            aria-label="goatly home"
            className="rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-hat"
          >
            <Wordmark variant={isHome ? "rise" : "static"} className="block h-9 w-auto" />
          </Link>
          <div className="flex items-center justify-end gap-6">
            <a href={GITHUB} className={link}>
              GitHub
            </a>
          </div>
        </nav>
      </header>

      <div className="mx-auto max-w-5xl px-6 pt-17">
        {children}
        <footer className="border-t border-ear pt-6 pb-10 text-center text-sm text-slate dark:border-edge dark:text-horn">
          <a href={GITHUB} className={link}>
            goatly-org/goatly
          </a>{" "}
          · MIT
        </footer>
      </div>
    </>
  )
}
