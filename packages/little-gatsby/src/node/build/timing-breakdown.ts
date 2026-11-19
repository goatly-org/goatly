import { performance } from "node:perf_hooks"
import type { TimingSegment } from "../reporter-transports"

/**
 * The fixed segments of the build's timing breakdown (in this order). They cover the build's
 * wall-clock time without overlap: work that runs alongside another segment (bundling while the
 * page queries run) only counts where the build waits for it.
 */
export const BUILD_SEGMENTS = [
  { key: "bootstrap", label: "bootstrap" },
  { key: "staticQueries", label: "static queries" },
  { key: "pageQueries", label: "page queries" },
  { key: "bundle", label: "bundling (waited)" },
  { key: "render", label: "static HTML" },
  { key: "postBuild", label: "onPostBuild" },
  { key: "finalize", label: "write state" },
] as const

export type BuildSegment = (typeof BUILD_SEGMENTS)[number]["key"]

/**
 * Splits the build's wall-clock time into the predefined segments: each `until()` attributes the
 * time since the previous checkpoint to a segment, so the segments always add up to the total.
 */
export class SegmentClock {
  private last: number
  private readonly ms = Object.fromEntries(BUILD_SEGMENTS.map((s) => [s.key, 0])) as Record<
    BuildSegment,
    number
  >

  constructor(start = performance.now()) {
    this.last = start
  }

  /** the time from the previous checkpoint to `at` (default: now) belongs to `segment` */
  until(segment: BuildSegment, at = performance.now()) {
    const end = Math.max(this.last, at)
    this.ms[segment] += end - this.last
    this.last = end
  }

  /** milliseconds per segment */
  totals(): Record<BuildSegment, number> {
    return { ...this.ms }
  }

  /** all predefined segments (also the empty ones), in order */
  segments(): TimingSegment[] {
    return BUILD_SEGMENTS.map((s) => ({ key: s.key, label: s.label, ms: this.ms[s.key] }))
  }
}
