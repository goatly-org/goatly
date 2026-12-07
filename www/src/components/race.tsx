import { useEffect, useRef, useState, type CSSProperties } from "react"
import { GoatScene } from "./goat"
import { whenInView } from "./in-view"

// docs/benchmarks.md: 20,000 Markdown posts (21,022 pages), wall time in seconds
const LANES = ["Gatsby 5", "goatly on Node", "goatly on Bun"]
const SCENARIOS = [
  { label: "Cold build", times: [125.2, 59.3, 44.4], faster: ["", "2.1×", "2.8×"] },
  { label: "Warm build", times: [23.6, 4.3, 3.8], faster: ["", "5.4×", "6.2×"] },
  { label: "One post edited", times: [31.0, 7.7, 6.0], faster: ["", "4.0×", "5.1×"] },
  { label: "Template edited", times: [34.1, 10.7, 7.0], faster: ["", "3.2×", "4.9×"] },
]

/** how long the slowest lane (Gatsby) takes to cross the track, in ms */
const RACE_MS = 3200

/**
 * The builds as a race. Every bar grows at the same speed and stops at its build time, so the
 * finished race is a bar chart of the build times. A goat trots on each goatly bar and jumps when
 * its build is done.
 *
 * The markup is the finished race of the first scenario. While a race runs, the bars (`--fill`), the
 * times and `data-state` of the lanes are set here, not through React, so a re-render (a click on
 * another scenario) doesn't touch them.
 */
export function Race() {
  const [active, setActive] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const frame = useRef(0)

  /** `seconds` of build time into the race; `null`: the finished race, at rest */
  const paint = (index: number, seconds: number | null) => {
    const { times } = SCENARIOS[index]!
    const lanes = root.current?.querySelectorAll<HTMLElement>("[data-lane]") ?? []
    lanes.forEach((lane, i) => {
      const time = times[i]!
      const value = seconds === null ? time : Math.min(seconds, time)
      lane.style.setProperty("--fill", String(value / times[0]!))
      lane.querySelector("[data-time]")!.textContent = `${value.toFixed(1)} s`
      const state = seconds === null ? "rest" : value < time ? "running" : "done"
      if (lane.dataset.state !== state) lane.dataset.state = state
    })
  }

  const run = (index: number) => {
    cancelAnimationFrame(frame.current)
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      paint(index, null)
      return
    }
    const max = SCENARIOS[index]!.times[0]!
    const start = performance.now()
    const tick = (now: number) => {
      const seconds = ((now - start) / RACE_MS) * max
      paint(index, seconds)
      if (seconds < max) frame.current = requestAnimationFrame(tick)
    }
    paint(index, 0)
    frame.current = requestAnimationFrame(tick)
  }

  useEffect(() => {
    const stop = whenInView(
      root.current!,
      (animate) => {
        if (animate) run(0)
      },
      () => paint(0, 0),
    )
    return () => {
      stop()
      cancelAnimationFrame(frame.current)
    }
  }, [])

  const scenario = SCENARIOS[active]!
  return (
    <div ref={root} className="race">
      <div className="mb-10 flex flex-wrap justify-center gap-2" role="group" aria-label="Build">
        {SCENARIOS.map((s, i) => (
          <button
            key={s.label}
            type="button"
            aria-pressed={i === active}
            className="race-tab"
            onClick={() => {
              setActive(i)
              run(i)
            }}
          >
            {s.label}
          </button>
        ))}
      </div>
      <ul className="flex flex-col gap-7">
        {LANES.map((name, i) => (
          <li
            key={name}
            data-lane={i === 0 ? "gatsby" : "goatly"}
            // the finished race of the first scenario; `--fill` overrides it while a race runs
            style={
              { "--final": SCENARIOS[0]!.times[i]! / SCENARIOS[0]!.times[0]! } as CSSProperties
            }
          >
            <p className="flex items-baseline justify-between gap-4">
              <span className={i === 0 ? "text-cream/60" : "font-bold"}>{name}</span>
              {i > 0 && (
                <span className="race-badge">
                  <b className="font-display text-xl font-extrabold text-hat">
                    {scenario.faster[i]}
                  </b>{" "}
                  faster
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
                {`${SCENARIOS[0]!.times[i]!.toFixed(1)} s`}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
