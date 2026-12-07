import { useEffect, useRef, type CSSProperties } from "react"
import { GoatScene } from "./goat"
import { whenInView } from "./in-view"

// docs/benchmarks.md: the cold build of 20,000 Markdown posts (21,022 pages), wall time in seconds
const LANES = [
  { name: "Gatsby", time: 125.2 },
  { name: "goatly on Node", time: 59.3, faster: "2.1×" },
  { name: "goatly on Bun", time: 44.4, faster: "2.8×" },
]
const SLOWEST = Math.max(...LANES.map((lane) => lane.time))

/** how long the slowest lane (Gatsby) takes to cross the track, in ms */
const RACE_MS = 3200

/**
 * The cold build as a race. Every bar grows at the same speed and stops at its build time, so the
 * finished race is a bar chart of the build times. A goat trots on each goatly bar and jumps when
 * its build is done.
 *
 * The markup is the finished race. While the race runs, the bars (`--fill`), the times and
 * `data-state` of the lanes are set here, not through React.
 */
export function Race() {
  const root = useRef<HTMLUListElement>(null)

  useEffect(() => {
    const lanes = [...root.current!.querySelectorAll<HTMLElement>("[data-lane]")]
    /** `seconds` of build time into the race */
    const paint = (seconds: number) => {
      lanes.forEach((lane, i) => {
        const { time } = LANES[i]!
        const value = Math.min(seconds, time)
        lane.style.setProperty("--fill", String(value / SLOWEST))
        lane.querySelector("[data-time]")!.textContent = `${value.toFixed(1)} s`
        const state = value < time ? "running" : "done"
        if (lane.dataset.state !== state) lane.dataset.state = state
      })
    }
    let frame = 0
    const stop = whenInView(
      root.current!,
      (animate) => {
        if (!animate) return
        const start = performance.now()
        const tick = (now: number) => {
          const seconds = ((now - start) / RACE_MS) * SLOWEST
          paint(seconds)
          if (seconds < SLOWEST) frame = requestAnimationFrame(tick)
        }
        frame = requestAnimationFrame(tick)
      },
      () => paint(0),
    )
    return () => {
      stop()
      cancelAnimationFrame(frame)
    }
  }, [])

  return (
    <ul ref={root} className="race flex flex-col gap-7">
      {LANES.map((lane, i) => (
        <li
          key={lane.name}
          data-lane={i === 0 ? "gatsby" : "goatly"}
          // the finished race; `--fill` overrides it while the race runs
          style={{ "--final": lane.time / SLOWEST } as CSSProperties}
        >
          <p className="flex items-baseline justify-between gap-4">
            <span className={i === 0 ? "text-cream/60" : "font-bold"}>{lane.name}</span>
            {lane.faster && (
              <span className="race-badge">
                <b className="font-display text-xl font-extrabold text-hat">{lane.faster}</b> faster
              </span>
            )}
          </p>
          <div className="race-track">
            <div className="race-bar">
              {i > 0 && (
                <svg viewBox="20 30 162 140" className="race-goat" aria-hidden="true">
                  <GoatScene variant="static" shadow={false} />
                </svg>
              )}
            </div>
            <span data-time className="race-time">
              {`${lane.time.toFixed(1)} s`}
            </span>
          </div>
        </li>
      ))}
    </ul>
  )
}
