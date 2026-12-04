import type { WorkSpan } from "./query-worker"

/** work that ended is kept for this many more, for the collections reported late */
const MAX_CLOSED = 256

/** work in progress, see createWorkClock */
export interface Work {
  span: WorkSpan
  /** when it began: ms since the epoch, on the thread's own clock, and the thread's CPU time then */
  at: number
  from: number
  cpu: number | undefined
  /** time and CPU time of work within it that counts for another span */
  lessMs: number
  lessCpu: number
}

/**
 * Measures the work of a thread by kind (a WorkSpan each): its time, the CPU time the thread used
 * for it, and the time V8 paused the thread for garbage collections during it. Work may contain
 * work of another kind (a page query that runs while a page is rendered): that counts for its own
 * span only.
 *
 * Collections are reported after the fact – Node hands them over when the event loop turns, often
 * after the work they interrupted has ended – so each is matched to the work that ran when it
 * began.
 */
export function createWorkClock(options: {
  /** ms since the epoch (comparable across threads) */
  epoch(): number
  /** the thread's clock (ms), the one collections are timed with: performance.now() */
  now(): number
  /** the thread's CPU time so far (ms), undefined where it is not measured */
  cpu(): number | undefined
}) {
  /** work in progress, the innermost last */
  const open: Work[] = []
  /** work that ended, until no collection can have begun during it any more */
  const closed: Array<{ from: number; to: number; span: WorkSpan }> = []
  return {
    begin(span: WorkSpan): Work {
      const work: Work = {
        span,
        at: options.epoch(),
        from: options.now(),
        cpu: options.cpu(),
        lessMs: 0,
        lessCpu: 0,
      }
      open.push(work)
      return work
    },
    /** the work ended; `counted: false` leaves it out (it turned out to be none) */
    end(work: Work, counted = true) {
      const index = open.lastIndexOf(work)
      if (index < 0) return
      open.splice(index, 1)
      if (!counted) return
      const to = options.now()
      const cpu = options.cpu()
      const ms = to - work.from
      const cpuMs = work.cpu !== undefined && cpu !== undefined ? cpu - work.cpu : undefined
      const { span } = work
      span.ms += ms - work.lessMs
      span.start = Math.min(span.start, work.at)
      span.end = Math.max(span.end, work.at + ms)
      span.gcMs ??= 0
      if (cpuMs !== undefined) span.cpuMs = (span.cpuMs ?? 0) + cpuMs - work.lessCpu
      closed.push({ from: work.from, to, span })
      // (collections are reported within a turn of the event loop – or not at all, on Bun)
      if (closed.length > MAX_CLOSED) closed.shift()
      // (counted here: not the enclosing work's)
      const outer = open[index - 1]
      if (outer) {
        outer.lessMs += ms
        if (cpuMs !== undefined) outer.lessCpu += cpuMs
      }
    },
    /**
     * A collection that began at `start` (on the thread's clock) paused the thread for `ms`.
     * Collections are reported in the order they ran.
     */
    collected(start: number, ms: number) {
      // (work within other work ended first: it is found first)
      let at = closed.findIndex((work) => work.from <= start && start < work.to)
      let span = at < 0 ? undefined : closed[at]!.span
      if (!span) {
        for (let i = open.length - 1; i >= 0 && !span; i--)
          if (open[i]!.from <= start) span = open[i]!.span
      }
      if (span) span.gcMs = (span.gcMs ?? 0) + ms
      // no later collection began before this one
      for (at = closed.length - 1; at >= 0; at--) if (closed[at]!.to <= start) closed.splice(at, 1)
    },
  }
}

export type WorkClock = ReturnType<typeof createWorkClock>
