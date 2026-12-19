import { useEffect, useRef, type CSSProperties } from "react"
import { GoatScene } from "./goat"
import { whenInView } from "./in-view"

// The cold build of 20,000 Markdown posts (21,022 pages), wall time in seconds: Gatsby's from
// docs/benchmarks.md, goatly's the median of 10 runs of goatly 0.4.0
// (examples/benchmark-api/bench.mjs --sites markdown)
const LANES = [
  { name: "Gatsby", time: 125.2 },
  { name: "goatly on Node", time: 44.2, faster: "2.8×" },
  { name: "goatly on Bun", time: 35.7, faster: "3.5×" },
]
const SLOWEST = Math.max(...LANES.map((lane) => lane.time))
/** the seconds the axis below the lanes names (it has a tick every 10 s) */
const AXIS = [0, 30, 60, 90, 120]

/** how long the slowest lane (Gatsby) takes to cross the track, in ms */
const RACE_MS = 3200

/**
 * The cold build as a race. Every bar grows at the same speed and stops at its build time, so the
 * finished race is a bar chart of the build times, over an axis of seconds. A goat trots ahead of
 * each goatly bar, which is its trail, and jumps when its build is done.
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
    <div className="race" style={{ "--tick": 10 / SLOWEST } as CSSProperties}>
      <ul ref={root} className="race-lanes">
        {LANES.map((lane, i) => (
          <li
            key={lane.name}
            data-lane={i === 0 ? "gatsby" : "goatly"}
            // the finished race; `--fill` overrides it while the race runs
            style={{ "--final": lane.time / SLOWEST } as CSSProperties}
          >
            <p className="race-name">{lane.name}</p>
            <div className="race-track">
              <div className="race-bar">
                {i > 0 && (
                  <svg viewBox="20 30 162 140" className="race-goat" aria-hidden="true">
                    <GoatScene variant="static" shadow={false} />
                  </svg>
                )}
              </div>
              <p className="race-result">
                <span data-time className="race-time">
                  {`${lane.time.toFixed(1)} s`}
                </span>
                {lane.faster && <span className="race-badge">{lane.faster} faster</span>}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <p className="race-axis" aria-hidden="true">
        {AXIS.map((seconds, i) => (
          <span key={seconds} style={{ "--at": seconds / SLOWEST } as CSSProperties}>
            {i === AXIS.length - 1 ? `${seconds} s` : seconds}
          </span>
        ))}
      </p>
    </div>
  )
}
