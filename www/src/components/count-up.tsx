import { useEffect, useRef } from "react"
import { whenInView } from "./in-view"

function format(value: number, decimals: number) {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
}

/**
 * A number that counts from `from` to `to` when it scrolls into view. The markup holds the final
 * number. An invisible copy of it keeps the width while the digits change, unless the count starts
 * from a wider number (1,345 down to 51): then what follows the number moves along with it.
 */
export function CountUp({
  from = 0,
  to,
  decimals = 0,
  duration = 1600,
  delay = 0,
  suffix = "",
  className = "",
}: {
  from?: number
  to: number
  decimals?: number
  /** ms */
  duration?: number
  /** ms */
  delay?: number
  suffix?: string
  className?: string
}) {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const show = (value: number) => {
      element.textContent = format(value, decimals) + suffix
    }
    let frame = 0
    const stop = whenInView(
      element,
      (animate) => {
        if (!animate) return
        const start = performance.now() + delay
        const tick = (now: number) => {
          const progress = Math.min(1, Math.max(0, (now - start) / duration))
          // ease-out: fast at first, settles on the final number
          show(from + (to - from) * (1 - (1 - progress) ** 4))
          if (progress < 1) frame = requestAnimationFrame(tick)
        }
        frame = requestAnimationFrame(tick)
      },
      () => show(from),
    )
    return () => {
      stop()
      cancelAnimationFrame(frame)
      show(to)
    }
  }, [from, to, decimals, duration, delay, suffix])

  const final = format(to, decimals) + suffix
  if (format(from, decimals).length > format(to, decimals).length) {
    return (
      <span ref={ref} className={`tabular-nums ${className}`}>
        {final}
      </span>
    )
  }
  return (
    <span className={`inline-grid tabular-nums ${className}`}>
      <span aria-hidden="true" className="invisible col-start-1 row-start-1">
        {final}
      </span>
      <span ref={ref} className="col-start-1 row-start-1">
        {final}
      </span>
    </span>
  )
}
