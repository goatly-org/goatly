import { useEffect, useRef } from "react"
import type { CSSProperties, ReactNode } from "react"
import { Link } from "goatly"
import { easeInOut, playInView } from "../components/in-view"
import { link } from "../components/layout"
import { container, nth, SectionHead } from "../components/section"

// measured as in docs/benchmarks.md#install-size: a fresh npm install with React 18 and npm audit
// on 13 December 2026, of Gatsby 5.16.1 and goatly 0.4.0
const MEASURED = { gatsby: "5.16.1", goatly: "0.4.0", on: "13 December 2026" }
const GATSBY = { packages: 1342, megabytes: 443, vulnerabilities: 69 }
const GOATLY = { packages: 47, megabytes: 54, vulnerabilities: 0 }

const between = (from: number, to: number, t: number) => from + (to - from) * t

/**
 * A tile whose number counts from Gatsby's value down to goatly's when it scrolls into view, with
 * a graphic that shows the number of that moment. `timeline(tile)` returns what paints the tile
 * at `t` (0: Gatsby, 1: goatly). The markup is the end, and the tile has data-state="counting"
 * while it plays and "done" after (styles/sections.css).
 */
function Tile({
  timeline,
  duration,
  className,
  style,
  children,
}: {
  timeline: (tile: HTMLElement) => (t: number) => void
  /** ms */
  duration: number
  className: string
  style?: CSSProperties
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const tile = ref.current
    if (!tile) return
    const paint = timeline(tile)
    const stop = playInView(tile, { duration, delay: 600 }, (progress) => {
      paint(easeInOut(progress))
      tile.dataset.state = progress < 1 ? "counting" : "done"
    })
    return () => {
      stop()
      paint(1)
      delete tile.dataset.state
    }
  }, [timeline, duration])
  return (
    <div ref={ref} data-reveal="" className={`rise ${className}`} style={style}>
      {children}
    </div>
  )
}

// One dot per package, 47 in a row: goatly's packages are the first row, Gatsby's fill 28 rows
// and 26 dots of the next one.
const COLUMNS = GOATLY.packages
const FULL_ROWS = Math.floor(GATSBY.packages / COLUMNS)
const REST = GATSBY.packages % COLUMNS
const ROWS = FULL_ROWS + (REST ? 1 : 0)
const PITCH = 10

/** the dots that are lit are the packages the number shows: they go out from the last one */
function packagesTimeline(tile: HTMLElement) {
  const count = tile.querySelector("[data-count]")
  const rows = tile.querySelector(".lit-rows")
  const rest = tile.querySelector(".lit-rest")
  return (t: number) => {
    if (!count || !rows || !rest) return
    const packages = Math.round(between(GATSBY.packages, GOATLY.packages, t))
    count.textContent = packages.toLocaleString("en-US")
    // below goatly's row: the full rows that are lit, and the lit dots of the row after them
    const below = packages - COLUMNS
    const full = Math.floor(below / COLUMNS)
    rows.setAttribute("height", String(full * PITCH))
    rest.setAttribute("y", String((1 + full) * PITCH))
    rest.setAttribute("width", String((below % COLUMNS) * PITCH))
  }
}

function PackageDots() {
  return (
    <svg
      viewBox={`0 0 ${COLUMNS * PITCH} ${ROWS * PITCH}`}
      className="package-dots mt-8 w-full"
      role="img"
      aria-label={`One dot per installed package: ${GATSBY.packages.toLocaleString("en-US")} with Gatsby, ${GOATLY.packages} with goatly.`}
    >
      <defs>
        <pattern id="package-dot" width={PITCH} height={PITCH} patternUnits="userSpaceOnUse">
          <circle cx={PITCH / 2} cy={PITCH / 2} r="3.1" />
        </pattern>
        <clipPath id="package-lit">
          <rect className="lit-rows" y={PITCH} width={COLUMNS * PITCH} height="0" />
          <rect className="lit-rest" y={PITCH} width="0" height={PITCH} />
        </clipPath>
      </defs>
      <g className="dots-gone" fill="url(#package-dot)">
        <rect y={PITCH} width={COLUMNS * PITCH} height={(FULL_ROWS - 1) * PITCH} />
        <rect y={FULL_ROWS * PITCH} width={REST * PITCH} height={PITCH} />
      </g>
      <rect
        className="dots-lit"
        clipPath="url(#package-lit)"
        fill="url(#package-dot)"
        y={PITCH}
        width={COLUMNS * PITCH}
        height={(ROWS - 1) * PITCH}
      />
      {Array.from({ length: COLUMNS }, (_, n) => (
        <circle
          key={n}
          className="dot-goatly"
          style={{ "--n": n } as CSSProperties}
          cx={(n + 0.5) * PITCH}
          cy={PITCH / 2}
          r="3.1"
        />
      ))}
    </svg>
  )
}

// two circles whose areas are the install sizes
const OUTER = 54
const radius = (megabytes: number) => OUTER * Math.sqrt(megabytes / GATSBY.megabytes)

/** the yellow circle has the area of the megabytes the number shows */
function sizeTimeline(tile: HTMLElement) {
  const count = tile.querySelector("[data-count]")
  const circle = tile.querySelector(".circle-goatly")
  return (t: number) => {
    if (!count || !circle) return
    const megabytes = between(GATSBY.megabytes, GOATLY.megabytes, t)
    count.textContent = String(Math.round(megabytes))
    circle.setAttribute("r", String(radius(megabytes)))
    circle.setAttribute("cy", String(60 + OUTER - radius(megabytes)))
  }
}

function SizeCircles() {
  return (
    <svg viewBox="0 0 120 120" className="size-circles w-20 self-end" aria-hidden="true">
      <circle className="circle-gatsby" cx="60" cy="60" r={OUTER} />
      <circle
        className="circle-goatly"
        cx="60"
        cy={60 + OUTER - radius(GOATLY.megabytes)}
        r={radius(GOATLY.megabytes)}
      />
    </svg>
  )
}

/** the shield is an outline until the number is at zero (styles/sections.css) */
function vulnerabilitiesTimeline(tile: HTMLElement) {
  const count = tile.querySelector("[data-count]")
  return (t: number) => {
    if (!count) return
    count.textContent = String(
      Math.round(between(GATSBY.vulnerabilities, GOATLY.vulnerabilities, t)),
    )
  }
}

function Shield() {
  return (
    <svg viewBox="0 0 120 120" className="shield w-20 self-end" aria-hidden="true">
      <path
        className="shield-body"
        d="M60 8 L104 24 V58 C104 84 86 104 60 112 C34 104 16 84 16 58 V24 Z"
      />
      <path className="shield-check" pathLength="1" d="M40 60 L54 74 L82 44" />
    </svg>
  )
}

const card = "card grid grid-cols-[1fr_auto] items-start gap-x-4"

export function InstallSection() {
  return (
    <section className={`${container} py-24 md:py-40`}>
      <SectionHead index={1} eyebrow="Install size" title="Travel light." />
      <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-3">
        <Tile
          timeline={packagesTimeline}
          duration={2600}
          className="panel p-6 md:col-span-2 md:p-10 lg:row-span-2"
        >
          <p className="flex items-baseline gap-3">
            <span data-count="" className="stat-number text-hat tabular-nums">
              {GOATLY.packages}
            </span>
            <span className="text-lg font-bold">packages</span>
          </p>
          <PackageDots />
          <ul className="mt-6 flex gap-5 text-sm text-cream/70">
            <li className="flex items-center gap-2">
              <span className="size-2.5 rounded-full bg-hat" />
              goatly: {GOATLY.packages}
            </li>
            <li className="flex items-center gap-2">
              <span className="size-2.5 rounded-full bg-cream/30" />
              Gatsby: {GATSBY.packages.toLocaleString("en-US")}
            </li>
          </ul>
        </Tile>

        {/* the number has a row of its own: it is wider while it counts (443 MB) */}
        <Tile timeline={sizeTimeline} duration={2000} className={card} style={nth(1)}>
          <p className="col-span-2 flex items-baseline gap-2">
            <span data-count="" className="stat-number tabular-nums">
              {GOATLY.megabytes}
            </span>
            <span className="text-lg font-bold">MB</span>
          </p>
          <p>
            <span className="stat-label">on disk</span>
            <span className="stat-note">Gatsby: {GATSBY.megabytes} MB</span>
          </p>
          <SizeCircles />
        </Tile>

        <Tile timeline={vulnerabilitiesTimeline} duration={1800} className={card} style={nth(2)}>
          <p className="col-span-2">
            <span data-count="" className="stat-number tabular-nums">
              {GOATLY.vulnerabilities}
            </span>
          </p>
          <p>
            <span className="stat-label">vulnerabilities</span>
            <span className="stat-note">Gatsby: {GATSBY.vulnerabilities}</span>
          </p>
          <Shield />
        </Tile>
      </div>
      <p className="footnote">
        A fresh <code>npm install</code> with React 18 and <code>npm audit</code> on {MEASURED.on}:
        goatly {MEASURED.goatly} and Gatsby {MEASURED.gatsby}.{" "}
        <Link to="/docs/benchmarks/#install-size" className={link}>
          How it was measured
        </Link>
      </p>
    </section>
  )
}
