import type { HydrationReport } from "../../runtime/hydration-report"

export { HYDRATION_EVENT } from "../../runtime/hydration-report"

const MAX_MESSAGE_LINES = 30

function indent(text: string, prefix: string) {
  return text
    .split("\n")
    .map((l) => `${prefix}${l}`)
    .join("\n")
}

/** Terminal text for a batch of hydration mismatches reported by the browser. */
export function formatHydrationReport(report: HydrationReport): string | null {
  if (!report || typeof report.path !== "string" || !Array.isArray(report.issues)) return null
  const count = report.issues.length + (report.dropped || 0)
  if (count === 0) return null
  const lines = [
    `Hydration mismatch${count === 1 ? "" : "es"} on "${report.path}" – the server-rendered HTML differs from the first client render:`,
  ]
  for (const issue of report.issues) {
    let message = String(issue.message ?? "")
    const messageLines = message.split("\n")
    if (messageLines.length > MAX_MESSAGE_LINES)
      message = [...messageLines.slice(0, MAX_MESSAGE_LINES), "…"].join("\n")
    const label = issue.kind === "error" ? "re-rendered on the client" : "DOM keeps the server value"
    lines.push(indent(message, "  ").replace(/^ {2}/, "  • ") + `\n    (${label})`)
    if (issue.componentStack) lines.push(indent(issue.componentStack, "      "))
  }
  if (report.dropped > 0) lines.push(`  … and ${report.dropped} more (see the browser console)`)
  return lines.join("\n")
}
