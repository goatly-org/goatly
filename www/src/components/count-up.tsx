import { useEffect, useRef } from "react"
import { easeOut, playInView } from "./in-view"

function format(value: number, decimals: number) {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
}

/**
 * A number that counts up to `to` when it scrolls into view. The markup holds the final number,
 * and an invisible copy of it keeps the width while the digits change.
 */
export function CountUp({
  to,
  decimals = 0,
  duration = 1600,
  delay = 0,
  suffix = "",
  className = "",
}: {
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
    const stop = playInView(element, { duration, delay }, (progress) =>
      show(to * easeOut(progress)),
    )
    return () => {
      stop()
      show(to)
    }
  }, [to, decimals, duration, delay, suffix])

  const final = format(to, decimals) + suffix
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
