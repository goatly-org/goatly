import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"

const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
const fixture = path.resolve(import.meta.dirname, "fixtures/redact")

/** a copy of the Redact fixture with one extra page */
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
const build = (dir: string, env: Record<string, string> = {}) =>
  execFileSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", ...env },
  })

const sites: string[] = []
afterAll(() => {
  for (const dir of sites) fs.rmSync(dir, { recursive: true, force: true })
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

  it("fails a page that keeps suspending instead of hanging (Redact re-renders it forever)", () => {
    const dir = siteWith(`import { Suspense, use, useState } from "react"
function Owner() {
  // the promise is created by the component that suspends: Redact renders it again and again
  const [promise] = useState(() => new Promise((r) => setTimeout(() => r("value"), 5)))
  return <p>{use(promise)}</p>
}
export default function Extra() {
  return <main><Suspense fallback={<p>loading</p>}><Owner /></Suspense></main>
}
`)
    sites.push(dir)
    let output = ""
    const start = performance.now()
    try {
      build(dir, { LITTLE_GATSBY_RENDER_TIMEOUT: "2" })
    } catch (e: any) {
      output = `${e.stdout}${e.stderr}`
    }
    expect(output).toMatch(/Building static HTML failed for path "\/extra\/"/)
    expect(output).toMatch(/did not finish rendering within 2 s/)
    expect(performance.now() - start).toBeLessThan(60_000)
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
