import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { coreBin, redactFixtureCopy } from "./e2e-helpers"

/**
 * Render errors of pages rendered with Redact (little-gatsby's own test/ssr-errors.e2e covers
 * React): a copy of the Redact fixture with one extra page, built by little-gatsby.
 */

const bin = coreBin

/** a copy of the Redact fixture with one extra page */
const siteWith = (page: string): string => redactFixtureCopy({ "src/pages/extra.tsx": page })
const build = (dir: string, env: Record<string, string> = {}) =>
  execFileSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, LITTLE_GATSBY_SILENT: "", CI: "1", ...env },
  })

const sites: string[] = []
afterAll(() => {
  for (const dir of sites)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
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

  it("renders pages in query worker threads, which load the Redact renderer too", async () => {
    const dir = siteWith(`import { useState } from "react"
import { graphql } from "gatsby"
export default function Extra({ data }: { data: any }) {
  const [count] = useState(2)
  return (
    <main>
      <h1>Extra</h1>
      <p id="title">{data.site.siteMetadata.title}</p>
      <p id="count">Clicked {count} times</p>
    </main>
  )
}
export const query = graphql\`
  query ExtraTitle {
    site {
      siteMetadata {
        title
      }
    }
  }
\`
`)
    sites.push(dir)
    // queries and HTML in query workers (two, also on a machine with two CPUs), which evaluate
    // gatsby-config and load the renderer again
    const output = build(dir, {
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
    })
    expect(output).toContain("run page queries and build static HTML")
    const read = (p: string) => fs.readFileSync(path.join(dir, "public", p), "utf8")
    expect(read("extra/index.html")).toContain(
      '<main><h1>Extra</h1><p id="title">Redact fixture</p>' +
        '<p id="count">Clicked <!-- -->2<!-- --> times</p></main>',
    )
    // rendered with Redact (the React version it implements) and little-gatsby-redact's patches
    const { version } = await import("@tanstack/redact")
    expect(read("index.html")).toContain(`<p id="react-version-ssr">${version}</p>`)
    expect(read("redact-fixes/index.html")).toContain(
      `href="javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')"`,
    )
  })
})
