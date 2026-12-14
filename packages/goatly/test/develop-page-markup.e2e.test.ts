import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  freePort,
  newPage,
  pipeStdio,
  removeSite,
  stopProcess,
  waitForOutput,
} from "./e2e-helpers"

/**
 * develop serves what React rendered of the page (the body's and the Head export's markup) as a
 * build writes it: Vite's HTML transform only processes the document around it. Vite would join a
 * `srcset` anew (its line breaks become spaces, and the page doesn't hydrate without a mismatch),
 * move inline module scripts into modules of their own (a Head export's would run twice), rewrite
 * style attributes and replace `%NAME%` with env variables (also in the inline page data).
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const fixture = path.resolve(import.meta.dirname, "fixtures/react18")

const SRCSET = "/icon.svg 1x,\n/icon.svg 2x"
const BACKGROUND = "image-set(url(/icon.svg) 1x,url(/icon.svg) 2x)"
const SCRIPT = "window.__inlineModule = true"
const HEAD_SCRIPT = "window.__headRuns = (window.__headRuns || 0) + 1"
const DESCRIPTION = "Vite replaces %MODE% and %BASE_URL% in index.html"

const page = (outside: string) => `import { useState } from "react"
import { graphql } from "gatsby"
import outside from ${JSON.stringify(outside)}

export default function Markup({ data }) {
  const [clicks, setClicks] = useState(0)
  return (
    <main>
      <button id="count" onClick={() => setClicks(clicks + 1)}>{clicks}</button>
      <img id="img" src="/icon.svg" srcSet={${JSON.stringify(SRCSET)}} alt="" />
      <picture>
        <source type="image/webp" srcSet={${JSON.stringify(SRCSET)}} />
        <img id="picture" src="/icon.svg" alt="" />
      </picture>
      <div id="styled" style={{ backgroundImage: ${JSON.stringify(BACKGROUND)} }} />
      <script type="module" dangerouslySetInnerHTML={{ __html: ${JSON.stringify(SCRIPT)} }} />
      <p id="description">{data.site.siteMetadata.description}</p>
      <img id="outside" src={outside} alt="" />
    </main>
  )
}

export const Head = () => (
  <>
    <title>Markup</title>
    <link rel="preload" as="image" href="/icon.svg" imageSrcSet={${JSON.stringify(SRCSET)}} />
    <script type="module" dangerouslySetInnerHTML={{ __html: ${JSON.stringify(HEAD_SCRIPT)} }} />
  </>
)

export const query = graphql\`
  query Markup {
    site {
      siteMetadata {
        description
      }
    }
  }
\`
`

/** an html.js that writes the markup twice: the second copy is the document's, not the page's */
const customHtml = `export default function HTML(props) {
  return (
    <html {...props.htmlAttributes}>
      <head>
        <meta charSet="utf-8" />
        {props.headComponents}
      </head>
      <body {...props.bodyAttributes}>
        {props.preBodyComponents}
        <div key="body" id="___gatsby" dangerouslySetInnerHTML={{ __html: props.body }} />
        <template id="copy" dangerouslySetInnerHTML={{ __html: props.body }} />
        {props.postBodyComponents}
      </body>
    </html>
  )
}
`

/** a copy of the fixture with the page, and an image outside the site (outside server.fs.allow) */
function siteWith(html: "fixture" | "custom" | "default"): { dir: string; outsideDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-develop-markup-"))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-develop-markup-outside-"))
  for (const entry of ["src", "static", "gatsby-ssr.tsx", "gatsby-browser.tsx", "package.json"])
    fs.cpSync(path.join(fixture, entry), path.join(dir, entry), { recursive: true })
  fs.symlinkSync(
    fs.realpathSync(path.join(fixture, "node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  fs.writeFileSync(
    path.join(dir, "gatsby-config.mjs"),
    `export default ${JSON.stringify({
      siteMetadata: { title: "React 18 fixture", description: DESCRIPTION },
      trailingSlash: "always",
    })}\n`,
  )
  // (over Vite's assetsInlineLimit: a URL, not a data: URL)
  const svg = fs.readFileSync(path.join(fixture, "static/icon.svg"), "utf8")
  fs.writeFileSync(path.join(outsideDir, "outside.svg"), `${svg}<!--${"x".repeat(8192)}-->\n`)
  const outside = path
    .relative(path.join(dir, "src/pages"), path.join(outsideDir, "outside.svg"))
    .replaceAll("\\", "/")
  fs.writeFileSync(path.join(dir, "src/pages/markup.tsx"), page(outside))
  if (html !== "fixture") fs.rmSync(path.join(dir, "src/html.tsx"))
  if (html === "custom") fs.writeFileSync(path.join(dir, "src/html.jsx"), customHtml)
  return { dir, outsideDir }
}

describe.each([
  ["the default document", "default", await freePort()],
  ["the fixture's html.tsx", "fixture", await freePort()],
  ["a html.js that writes the markup twice", "custom", await freePort()],
] as const)("e2e: develop serves the page's markup unchanged (%s)", (_name, html, port) => {
  let site = { dir: "", outsideDir: "" }
  let child: ChildProcess | undefined
  beforeAll(async () => {
    site = siteWith(html)
    child = spawn(process.execPath, [bin, "develop", "-p", String(port)], {
      cwd: site.dir,
      stdio: pipeStdio,
      env: { ...process.env, GOATLY_SILENT: "" },
    })
    // (on its own port: develop takes the next one when the port is in use)
    await waitForOutput(child, `:${port}/___graphql`, "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(site.dir)
    removeSite(site.outsideDir)
  })

  it("keeps what React rendered as it is, and transforms the rest of the document", async () => {
    const res = await fetch(`http://localhost:${port}/markup/`)
    expect(res.status).toBe(200)
    const document = await res.text()
    const head = document.slice(0, document.indexOf("</head>"))
    // (the page's copy of the markup only, not the custom html.js's)
    let root = document.slice(document.indexOf('<div id="___gatsby">'))
    if (root.includes('<template id="copy">'))
      root = root.slice(0, root.indexOf('<template id="copy">'))
    expect(root).toContain(`<img id="img" src="/icon.svg" srcSet="${SRCSET}"`)
    expect(root).toContain(`<source type="image/webp" srcSet="${SRCSET}"/>`)
    expect(root).toContain(`style="background-image:${BACKGROUND}"`)
    expect(root).toContain(`<script type="module">${SCRIPT}</script>`)
    expect(root).toContain(`<p id="description">${DESCRIPTION}</p>`)
    // the Head export's markup
    expect(head).toContain(`imageSrcSet="${SRCSET}"`)
    expect(head).toContain(`<script type="module" data-gatsby-head="true">${HEAD_SCRIPT}</script>`)
    expect(head + root).not.toContain("html-proxy")
    // the inline page data: `%` escaped, so that Vite's env replacement leaves it as it is
    expect(document).toContain(DESCRIPTION.replaceAll("%", "\\u0025"))
    // the document around it is still Vite's: its client, the entry module
    expect(document).toContain(`<script type="module" src="/@vite/client"></script>`)
    // an imported asset outside server.fs.allow: allowed before the browser asks for it, as when
    // the transform saw its URL in the markup
    const src = /<img id="outside" src="([^"]+)"/.exec(root)?.[1]
    expect(src).toMatch(/outside\.svg$/)
    expect((await fetch(`http://localhost:${port}${src}`)).status).toBe(200)
  })

  it.skipIf(!chromium)("hydrates the page without a mismatch", async () => {
    const browser = await chromium.launch()
    try {
      const { page: tab, errors } = await newPage(browser, { warnings: true })
      await tab.goto(`http://localhost:${port}/markup/`)
      // a click before hydration does nothing: click until the handler answers
      await expect
        .poll(async () => {
          await tab.click("#count")
          return Number(await tab.textContent("#count"))
        })
        .toBeGreaterThan(0)
      expect(await tab.evaluate(() => (window as any).__inlineModule)).toBe(true)
      expect(await tab.evaluate(() => (window as any).__headRuns)).toBe(1)
      expect(await tab.getAttribute("#img", "srcset")).toBe(SRCSET)
      expect(await tab.textContent("#description")).toBe(DESCRIPTION)
      expect(
        await tab.evaluate(
          () => (document.querySelector("#outside") as HTMLImageElement).naturalWidth,
        ),
      ).toBeGreaterThan(0)
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  })
})
