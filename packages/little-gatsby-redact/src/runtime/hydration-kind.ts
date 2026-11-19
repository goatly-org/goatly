/**
 * Hydration mismatches where Redact, with little-gatsby-redact's hydration patch, keeps the
 * server's DOM (like React 19) are warnings in the develop hydration report; everything else is an
 * error (see redact-patches/hydration.ts, which writes this message).
 */
export function hydrationIssueKind(error: unknown): "error" | "warning" {
  const message = String((error as { message?: unknown } | null)?.message ?? error)
  return /the server's value is kept/.test(message) ? "warning" : "error"
}
