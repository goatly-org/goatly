import { describe, expect, it } from "vitest"
import { preact } from "../src/index"
import { validatePreactOptions } from "../src/options"

describe("preact()", () => {
  it("describes the renderer module and its options", () => {
    const descriptor = preact({ debug: true })
    expect(descriptor.name).toBe("preact")
    expect(descriptor.module).toMatch(/^file:.*\/renderer\.js$/)
    expect(descriptor.options).toEqual({ debug: true })
    expect(preact().options).toEqual({})
  })

  it("accepts its options", () => {
    expect(validatePreactOptions(undefined)).toEqual([])
    expect(validatePreactOptions({})).toEqual([])
    expect(validatePreactOptions({ debug: true, devtools: false })).toEqual([])
    expect(validatePreactOptions({ debug: undefined })).toEqual([])
  })

  it("reports invalid options", () => {
    expect(validatePreactOptions(null)).toHaveLength(1)
    expect(validatePreactOptions([])).toHaveLength(1)
    expect(validatePreactOptions({ debug: "yes" })).toEqual([
      '"preact.debug" must be true or false',
    ])
    expect(validatePreactOptions({ preset: "nano" })).toEqual([
      'unknown key "preact.preset" (options: debug, devtools)',
    ])
  })
})
