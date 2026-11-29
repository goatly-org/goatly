import { describe, expect, it } from "vitest"
import { compatEnv, GATSBY_ENV_ALIASES } from "../src/node/utils/env"

describe("compatEnv", () => {
  it("reads the goatly name of an option Gatsby has too", () => {
    expect(compatEnv("GOATLY_ACTIVE_ENV", { GOATLY_ACTIVE_ENV: "staging" })).toBe("staging")
  })

  it("falls back to the Gatsby name, so Gatsby sites keep working", () => {
    for (const [goatly, gatsby] of Object.entries(GATSBY_ENV_ALIASES))
      expect(compatEnv(goatly as keyof typeof GATSBY_ENV_ALIASES, { [gatsby]: "1" })).toBe("1")
  })

  it("prefers the goatly name when both are set", () => {
    const env = { GOATLY_ACTIVE_ENV: "goatly", GATSBY_ACTIVE_ENV: "gatsby" }
    expect(compatEnv("GOATLY_ACTIVE_ENV", env)).toBe("goatly")
  })

  it("treats an empty goatly variable as not set", () => {
    const env = { GOATLY_ACTIVE_ENV: "", GATSBY_ACTIVE_ENV: "gatsby" }
    expect(compatEnv("GOATLY_ACTIVE_ENV", env)).toBe("gatsby")
  })

  it("is undefined when neither is set", () => {
    expect(compatEnv("GOATLY_VERBOSE", {})).toBeUndefined()
  })

  it("maps Gatsby names only: goatly's own options have no GATSBY_ alias", () => {
    for (const [goatly, gatsby] of Object.entries(GATSBY_ENV_ALIASES)) {
      // each alias is the same option with Gatsby's prefix, not a goatly-only option
      expect(gatsby).toBe(goatly.replace("GOATLY", "GATSBY"))
    }
    expect(Object.keys(GATSBY_ENV_ALIASES)).not.toContain("GOATLY_WORKERS")
    expect(Object.keys(GATSBY_ENV_ALIASES)).not.toContain("GOATLY_HEAP_LIMIT")
  })
})
