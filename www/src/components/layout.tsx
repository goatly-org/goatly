import { useEffect, type ReactNode } from "react"
import { Link, graphql, useStaticQuery, withPrefix } from "goatly"
import { DesignPicker } from "./design-picker"
import { useReveal } from "./in-view"
import { Wordmark } from "./wordmark"

export const GITHUB = "https://github.com/goatly-org/goatly"
const NPM = "https://www.npmjs.com/package/goatly"

export const link =
  "underline underline-offset-3 hover:decoration-hat focus-visible:outline-2 focus-visible:outline-hat"

/**
 * Scroll distance (px) over which the hero goat climbs into its hole and the header goat out. The
 * homepage hero stays pinned for this distance.
 */
export const CLIMB_DISTANCE = 640

/**
 * Sets `--climb` on the root element: 0 at the top of the page, 1 once the page is scrolled by
 * CLIMB_DISTANCE (or to its end, if it is shorter). With reduced motion it jumps from 0 to 1 halfway.
 * Only a fallback: where scroll-driven animations are supported, global.css does it natively.
 */
function useClimbProgress(enabled: boolean) {
  useEffect(() => {
    if (!enabled || CSS.supports("animation-timeline: scroll()")) return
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

/** the head nod of assets/brand/motion/goatly-nod.svg, without its pause at the start */
const NOD: Keyframe[] = [
  // the first swing starts fast, so the nod answers the click at once
  { transform: "rotate(0deg)", offset: 0, easing: "ease-out" },
  { transform: "rotate(9deg)", offset: 0.25, easing: "ease-in-out" },
  { transform: "rotate(-2deg)", offset: 0.5, easing: "ease-in-out" },
  { transform: "rotate(7deg)", offset: 0.75, easing: "ease-in-out" },
  { transform: "rotate(0deg)", offset: 1 },
]
const NOD_MS = 960

/** how long a tap on a touch screen keeps the hat up */
const TAP_TIP_MS = 1600

/**
 * Every click anywhere on the page (links and buttons included) makes the goats nod. A tap on a goat
 * on a touch screen tips its hat for a moment (with a mouse, :hover does it, see global.css).
 */
function useGoatReactions() {
  useEffect(() => {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)")
    const timers = new Map<Element, number>()
    let lastPressNod = 0
    const nod = () => {
      if (reduceMotion.matches) return
      for (const head of document.querySelectorAll(".goat-scene .head-nod")) {
        if (!head.closest(".goat-still")) head.animate(NOD, NOD_MS)
      }
    }
    // mouse and pen: nod on press, not on release. Touch: on the tap (click), so that starting to
    // scroll doesn't nod. Keyboard activation also fires click.
    const onClick = () => {
      if (performance.now() - lastPressNod > 500) nod()
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch") {
        lastPressNod = performance.now()
        nod()
      }
      if (event.pointerType === "mouse") return
      const goat = (event.target as Element | null)?.closest?.(".goat-tip")
      if (!goat) return
      goat.setAttribute("data-tipped", "")
      window.clearTimeout(timers.get(goat))
      timers.set(
        goat,
        window.setTimeout(() => goat.removeAttribute("data-tipped"), TAP_TIP_MS),
      )
    }
    // capture: also clicks whose handlers stop propagation
    document.addEventListener("click", onClick, { capture: true })
    document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true })
    return () => {
      document.removeEventListener("click", onClick, { capture: true })
      document.removeEventListener("pointerdown", onPointerDown, { capture: true })
      for (const timer of timers.values()) window.clearTimeout(timer)
    }
  }, [])
}

export default function Layout({ children, pathname }: { children: ReactNode; pathname: string }) {
  // the homepage has the big goat, which climbs into the header while scrolling
  // location.pathname keeps the path prefix (/goatly/ on GitHub Pages)
  const isHome = pathname === withPrefix("/")
  useClimbProgress(isHome)
  useGoatReactions()
  useReveal(pathname)
  const { site } = useStaticQuery<{ site: { siteMetadata: { version: string } } }>(graphql`
    query SiteVersion {
      site {
        siteMetadata {
          version
        }
      }
    }
  `)
  const { version } = site.siteMetadata
  return (
    <>
      <header className="site-header fixed inset-x-0 top-0 z-10 bg-cream/85 backdrop-blur dark:bg-charcoal/85">
        <nav className="mx-auto grid max-w-5xl grid-cols-[1fr_auto_1fr] items-center gap-6 px-6 py-4">
          <div className="flex items-center gap-6">
            <a
              href={NPM}
              aria-label={`goatly ${version} on npm`}
              className="version rounded-full border border-ear px-2.5 py-0.5 font-mono text-xs font-bold tabular-nums hover:border-hat focus-visible:outline-2 focus-visible:outline-hat dark:border-edge dark:hover:border-hat"
            >
              v{version}
            </a>
          </div>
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

      <div className="pt-17">
        {children}
        <footer className="site-footer mx-auto max-w-5xl px-6">
          <p className="border-t border-ear pt-6 pb-10 text-center text-sm text-slate dark:border-edge dark:text-horn">
            Static sites only (SSG). Built with goatly, TanStack Redact and Tailwind CSS.
            <br />
            <a href={GITHUB} className={link}>
              goatly-org/goatly
            </a>{" "}
            · MIT
          </p>
        </footer>
      </div>
      <DesignPicker />
    </>
  )
}
