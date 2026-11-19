import { describe, expect, it } from "vitest"
import { hydrationIssueKind } from "../src/runtime/hydration-kind"

describe("hydrationIssueKind (develop hydration report)", () => {
  it("reports a mismatch where the hydration patch keeps the server's value as a warning", () => {
    // the message of redact-patches/hydration.ts
    const kept = new Error(
      `Hydration mismatch on <p> for "title": the server's value is kept, like React does (it is not patched up). Render values that differ in the browser in an effect, or add suppressHydrationWarning.`,
    )
    expect(hydrationIssueKind(kept)).toBe("warning")
  })

  it("reports other mismatches as errors", () => {
    expect(hydrationIssueKind(new Error("Hydration mismatch on <p> for text."))).toBe("error")
    expect(hydrationIssueKind(new Error('Hydration mismatch on <p> for "id".'))).toBe("error")
  })

  it("reports values that are not errors as errors", () => {
    // production builds of Redact report no error object
    expect(hydrationIssueKind(undefined)).toBe("error")
    expect(hydrationIssueKind(null)).toBe("error")
    expect(hydrationIssueKind({ digest: "x" })).toBe("error")
  })
})
