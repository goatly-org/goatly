import { describe, expect, it } from "vitest"
import { withInstallVersions } from "../release-lib.mjs"

describe("withInstallVersions", () => {
  const before = `"gatsby": "npm:goatly@^0.3.3",
"@goatly/source-filesystem": "^0.3.3"
"gatsby-source-filesystem": "npm:@goatly/source-filesystem@^0.3.3"
"@goatly/image": "^0.3.3"`
  const changes = [
    { name: "goatly", to: "0.4.0" },
    { name: "@goatly/source-filesystem", to: "0.4.0" },
  ]

  it("names the new versions, also of a package installed under another name", () => {
    expect(withInstallVersions(before, changes)).toBe(`"gatsby": "npm:goatly@^0.4.0",
"@goatly/source-filesystem": "^0.4.0"
"gatsby-source-filesystem": "npm:@goatly/source-filesystem@^0.4.0"
"@goatly/image": "^0.3.3"`)
  })

  it("leaves them for a prerelease", () => {
    const pre = changes.map((change) => ({ ...change, to: "0.4.0-beta.0" }))
    expect(withInstallVersions(before, pre)).toBe(before)
  })
})
