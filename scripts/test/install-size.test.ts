import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { chart, dataFile, files, parse, reusable } from "../install-size.mjs"

const root = path.resolve(import.meta.dirname, "../..")
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8")

const data = {
  date: "2027-01-05",
  npm: "10.9",
  platform: "Linux x64",
  gatsby: { version: "5.17.0", packages: 1200, bytes: 400_400_000, vulnerabilities: 12 },
  goatly: { version: "1.10.0", packages: 100, bytes: 50_000_000, vulnerabilities: 0 },
}

describe("install size", () => {
  it("is the same in the READMEs, the chart and the docs as in the data", () => {
    for (const [file, content] of Object.entries(files(parse(read(dataFile))))) {
      expect(read(file), file).toBe(content)
    }
  })

  it("writes new numbers to every file", () => {
    const written = files(parse(JSON.stringify(data)))
    for (const file of ["README.md", "packages/goatly/README.md"]) {
      expect(written[file]).toContain(
        "- **Install size:** An install has 100 packages instead of 1,200.\n",
      )
      expect(written[file]).toContain(
        "Gatsby 5.17.0 installs 1,200 packages, 400 MB, with 12 npm audit vulnerabilities; goatly 1.10.0 installs 100 packages, 50 MB, with 0 vulnerabilities.",
      )
    }
    expect(written["docs/benchmarks.md"]).toContain(
      "| 1,200 packages and 400 MB with Gatsby, 100 and 50 MB with goatly ",
    )
    expect(written["docs/benchmarks.md"]).toContain(`the newest run, of 5 January 2027:

|                    | Gatsby 5.17.0 | goatly 1.10.0 |
| ------------------ | ------------: | ------------: |
| Packages installed |         1,200 |           100 |
| Size               |        400 MB |         50 MB |
| Vulnerabilities    |            12 |             0 |
`)
  })

  it("draws a bar for each number but zero", () => {
    const bars = (svg: string) => svg.match(/<path [^>]*fill=/g)?.length
    expect(bars(chart(data, "light"))).toBe(5)
    expect(chart(data, "dark")).toContain("12× fewer")
    const vulnerable = { ...data, goatly: { ...data.goatly, vulnerabilities: 12 } }
    expect(bars(chart(vulnerable, "light"))).toBe(6)
  })

  it("reuses Gatsby's numbers of the same day, npm and platform only", () => {
    expect(reusable(data, data)).toBe(data.gatsby)
    for (const change of [{ date: "2027-01-06" }, { npm: "11.0" }, { platform: "macOS arm64" }]) {
      expect(reusable(data, { ...data, ...change })).toBeUndefined()
    }
  })

  it("takes only numbers and versions of full releases", () => {
    const goatly = (change: object) =>
      JSON.stringify({ ...data, goatly: { ...data.goatly, ...change } })
    expect(() => parse(goatly({ version: "1.10.0-rc.1" }))).toThrow("unexpected value")
    expect(() => parse(goatly({ packages: "<script>" }))).toThrow("unexpected number")
    expect(() => parse(goatly({ packages: 0 }))).toThrow("unexpected number")
    expect(parse(goatly({ extra: "dropped" }))).toEqual(data)
  })
})
