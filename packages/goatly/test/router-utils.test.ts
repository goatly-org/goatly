import { describe, expect, it } from "vitest"
import { pick, trimSlashes } from "../src/runtime/router/utils"

describe("trimSlashes", () => {
  it("removes the slashes at the start and the end", () => {
    const cases = { "": "", "/": "", "///": "", a: "a", "/a": "a", "a//": "a", "//a//b//": "a//b" }
    for (const [path, trimmed] of Object.entries(cases)) expect(trimSlashes(path)).toBe(trimmed)
  })

  it("matches a path with many slashes in linear time", () => {
    const start = performance.now()
    expect(pick([{ path: "/a" }], `/a${"/".repeat(200_000)}b`)).toBeNull()
    expect(performance.now() - start).toBeLessThan(1000)
  })
})
