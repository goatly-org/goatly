import type { HydrationReport } from "../../runtime/hydration-report"

export { HYDRATION_EVENT } from "../../runtime/hydration-report"

const MAX_MESSAGE_LINES = 30

function indent(text: string, prefix: string) {
  return text
    .split("\n")
    .map((l) => `${prefix}${l}`)
    .join("\n")
}

/**
 * Terminal text for a batch of hydration mismatches reported by the browser. The payload comes
 * over the HMR websocket, so anything that isn't shaped like a report is ignored, not trusted.
 */
export function formatHydrationReport(report: HydrationReport): string | null {
  if (!report || typeof report.path !== "string" || !Array.isArray(report.issues)) return null
  const issues = report.issues.filter((i) => i && typeof i === "object")
  const dropped = Number.isFinite(report.dropped) && report.dropped > 0 ? report.dropped : 0
  const count = issues.length + dropped
  if (count === 0) return null
  const lines = [
    `Hydration mismatch${count === 1 ? "" : "es"} on "${report.path}" – the server-rendered HTML differs from the first client render:`,
  ]
  for (const issue of issues) {
    let message = String(issue.message ?? "")
    const messageLines = message.split("\n")
    if (messageLines.length > MAX_MESSAGE_LINES)
      message = [...messageLines.slice(0, MAX_MESSAGE_LINES), "…"].join("\n")
    const label =
      issue.kind === "error" ? "re-rendered on the client" : "DOM keeps the server value"
    lines.push(indent(message, "  ").replace(/^ {2}/, "  • ") + `\n    (${label})`)
    if (typeof issue.componentStack === "string" && issue.componentStack)
      lines.push(indent(issue.componentStack, "      "))
  }
  if (dropped > 0) lines.push(`  … and ${dropped} more (see the browser console)`)
  return lines.join("\n")
}

/**
 * Listener for the hydration event on the client hot channel. Vite calls these without a
 * try/catch from its websocket message handler, so a throw there would end the dev server.
 */
export function createHydrationReportListener(warn: (text: string) => void) {
  return (report: unknown) => {
    try {
      const text = formatHydrationReport(report as HydrationReport)
      if (text) warn(text)
    } catch {}
  }
}
