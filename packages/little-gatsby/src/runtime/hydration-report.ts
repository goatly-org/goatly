/**
 * Develop only: collects hydration mismatches in the browser and sends them to the dev server,
 * which prints them in the terminal (React only logs them to the browser console).
 *
 * Covers both what React recovers from (`onRecoverableError`: the server HTML is thrown away and
 * re-rendered on the client) and what React 18 merely warns about (attribute mismatches such as
 * `className`: the DOM keeps the server value until the element re-renders).
 */

export const HYDRATION_EVENT = "little-gatsby:hydration-mismatch"

export interface HydrationIssue {
  kind: "error" | "warning"
  message: string
  componentStack?: string
}

export interface HydrationReport {
  path: string
  issues: HydrationIssue[]
  /** issues beyond the limit that were not sent */
  dropped: number
}

const MAX_ISSUES = 10
const MAX_STACK_FRAMES = 6

const HYDRATION_WARNING_RE =
  /did not match\. Server:|Text content did not match|Expected server HTML to contain|Did not expect server HTML to contain|Extra attributes from the server|A tree hydrated but some attributes|Hydration failed|An error occurred during hydration/

/** Is this `console.error` call one of React's (18 or 19) hydration mismatch warnings? */
export function isHydrationWarning(args: unknown[]): boolean {
  return typeof args[0] === "string" && HYDRATION_WARNING_RE.test(args[0])
}

/** Formats a React 18 `console.error("Warning: ...%s", ...args)` call; the trailing stack is split off. */
export function formatReactWarning(args: unknown[]): HydrationIssue {
  const [format, ...rest] = args as [string, ...unknown[]]
  let i = 0
  let stack: string | undefined
  const message = format.replace(/%s/g, () => {
    const arg = rest[i++]
    const s = String(arg ?? "")
    if (/^\s*\n\s+at /.test(s)) {
      stack = s
      return ""
    }
    return s
  })
  const extra = rest.slice(i).map(String).join(" ")
  const text = `${message}${extra ? ` ${extra}` : ""}`.replace(/^Warning: /, "").trim()
  return {
    // React 18 also warns when it already threw the server HTML away
    kind: /replaced with client content|Hydration failed/.test(text) ? "error" : "warning",
    message: text,
    componentStack: stack,
  }
}

/** Keeps the innermost frames and makes dev-server URLs readable (`/@fs/abs/file.tsx?t=1:3:4` → `/abs/file.tsx:3:4`). */
export function shortenComponentStack(stack: string | undefined, origin = ""): string | undefined {
  if (!stack) return undefined
  const frames = stack
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("at "))
    .slice(0, MAX_STACK_FRAMES)
    .map((l) =>
      l
        .replace(origin, "")
        .replace(/\(\/@fs\//, "(/")
        .replace(/\?[^:)]*(?=:\d+:\d+\)|\))/, ""),
    )
  return frames.length ? frames.join("\n") : undefined
}

/** How long after start mismatches are collected (Suspense boundaries can hydrate late). */
const COLLECT_MS = 15_000
/** Mismatches arriving within this window are sent together. */
const BATCH_MS = 500

/**
 * Starts collecting. Returns the `onRecoverableError` handler for `hydrateRoot`. Issues are sent
 * in batches as hydration progresses; `console.error` is restored after `COLLECT_MS`.
 */
export function installHydrationReporter(hot: { send(event: string, data: unknown): void }) {
  let pending: HydrationIssue[] = []
  const seen = new Set<string>()
  let sent = 0
  let dropped = 0
  let batchTimer: ReturnType<typeof setTimeout> | undefined
  let active = true
  const path = window.location.pathname
  const origin = window.location.origin

  const flush = () => {
    clearTimeout(batchTimer)
    if (pending.length === 0 && dropped === 0) return
    const report: HydrationReport = { path, issues: pending, dropped }
    pending = []
    dropped = 0
    hot.send(HYDRATION_EVENT, report)
  }
  const add = (issue: HydrationIssue) => {
    if (!active || seen.has(issue.message)) return
    seen.add(issue.message)
    if (sent >= MAX_ISSUES) dropped++
    else {
      sent++
      pending.push({
        ...issue,
        componentStack: shortenComponentStack(issue.componentStack, origin),
      })
    }
    clearTimeout(batchTimer)
    batchTimer = setTimeout(flush, BATCH_MS)
  }

  const original = console.error
  const patched = function (this: unknown, ...args: unknown[]) {
    try {
      if (isHydrationWarning(args)) add(formatReactWarning(args))
    } catch {}
    return original.apply(this, args)
  }
  console.error = patched
  setTimeout(() => {
    active = false
    if (console.error === patched) console.error = original
    flush()
  }, COLLECT_MS)

  return function onRecoverableError(
    error: any,
    info?: { componentStack?: string; kind?: "error" | "warning" },
  ) {
    const cause = error?.cause instanceof Error ? ` (${error.cause.message})` : ""
    add({
      // a renderer can classify an issue (e.g. a difference it keeps the server's DOM for)
      kind: info?.kind ?? "error",
      message: `${error?.message ?? String(error)}${cause}`,
      componentStack: info?.componentStack,
    })
  }
}
