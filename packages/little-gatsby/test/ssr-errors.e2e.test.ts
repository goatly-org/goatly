import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
const fixture = path.resolve(import.meta.dirname, "fixtures/react18")

/** a copy of the React 18 fixture with one extra page */
function siteWith(page: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-ssr-errors-"))
  for (const entry of [
    "src",
    "static",
    "gatsby-config.mjs",
    "gatsby-ssr.tsx",
    "gatsby-browser.tsx",
    "package.json",
  ])
    fs.cpSync(path.join(fixture, entry), path.join(dir, entry), { recursive: true })
  fs.symlinkSync(
    fs.realpathSync(path.join(fixture, "node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  fs.writeFileSync(path.join(dir, "src/pages/extra.tsx"), page)
  return dir
}
const build = (dir: string) =>
  execFileSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1" },
  })

const sites: string[] = []
afterAll(() => {
  for (const dir of sites) removeSite(dir)
})

describe("e2e: render errors", () => {
  it("fails the page for an error inside a Suspense boundary (like Gatsby)", () => {
    const dir = siteWith(`import { Suspense } from "react"
import { Slice } from "gatsby"
export default function Extra() {
  return <main><Suspense fallback={<p>loading</p>}><Slice alias="footer" /></Suspense></main>
}
`)
    sites.push(dir)
    let output = ""
    try {
      build(dir)
    } catch (e: any) {
      output = `${e.stdout}${e.stderr}`
    }
    expect(output).toMatch(/Building static HTML failed for path "\/extra\/"/)
    expect(output).toMatch(/Gatsby Slices are not supported by little-gatsby/)
  })

  it("renders <Slice allowEmpty> as nothing", () => {
    const dir = siteWith(`import { Slice } from "gatsby"
export default function Extra() {
  return <main><h1>Extra</h1><Slice alias="footer" allowEmpty /></main>
}
`)
    sites.push(dir)
    build(dir)
    expect(fs.readFileSync(path.join(dir, "public/extra/index.html"), "utf8")).toContain(
      "<h1>Extra</h1>",
    )
  })
})
