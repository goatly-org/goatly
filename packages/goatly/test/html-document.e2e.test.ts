import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * The document of a page is rendered around a placeholder for the page's markup when the site has
 * no html.js of its own (see renderPage in runtime/ssr.tsx), and written in parts. A html.js of
 * the site gets the markup itself. Both ways write the same document.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const fixture = path.resolve(import.meta.dirname, "fixtures/react18")

/** markup that looks like what the renderer searches the document for */
const TRICKY = `<i data-x="</head>">x</i><meta name="__goatly_head__"/><noscript id="__goatly_head_rest__"></noscript>`

const TITLE = `<title data-gatsby-head="true">Extra page</title>`

const page = `import { useEffect, useState } from "react"
export default function Extra() {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  return (
    <main>
      <h1>Ünïcödé €😀 – {mounted ? "mounted" : "server"}</h1>
      <div id="tricky" dangerouslySetInnerHTML={{ __html: ${JSON.stringify(TRICKY)} }} />
    </main>
  )
}
export const Head = () => (
  <>
    <title>Extra page</title>
    <meta name="description" content="an extra page" />
    <style>{"body { margin: 0 }"}</style>
  </>
)
`

/** an html.js that needs the page's markup itself: it writes its length, and the markup twice */
const customHtml = `export default function HTML(props) {
  return (
    <html {...props.htmlAttributes}>
      <head>
        <meta charSet="utf-8" />
        {props.headComponents}
      </head>
      <body {...props.bodyAttributes} data-body-length={props.body.length}>
        {props.preBodyComponents}
        <div key="body" id="___gatsby" dangerouslySetInnerHTML={{ __html: props.body }} />
        <template id="copy" dangerouslySetInnerHTML={{ __html: props.body }} />
        {props.postBodyComponents}
      </body>
    </html>
  )
}
`

/** a copy of the React 18 fixture with the extra page: with its html.tsx, another one, or none */
function siteWith(html: "fixture" | "custom" | "default"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-html-document-"))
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
  if (html !== "fixture") fs.rmSync(path.join(dir, "src/html.tsx"))
  if (html === "custom") fs.writeFileSync(path.join(dir, "src/html.jsx"), customHtml)
  return dir
}

const build = (dir: string) =>
  execFileSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, GOATLY_SILENT: "", CI: "1" },
  })

const sites: string[] = []
afterAll(() => {
  for (const dir of sites) removeSite(dir)
})

const built = (html: "fixture" | "custom" | "default") => {
  const dir = siteWith(html)
  sites.push(dir)
  build(dir)
  return fs.readFileSync(path.join(dir, "public/extra/index.html"), "utf8")
}

describe("e2e: the document of a page", () => {
  it("is the same around a placeholder (no html.js) as with the markup passed to a html.js", () => {
    const withDefault = built("default")
    // (the fixture's html.tsx is Gatsby's default markup plus a marker in the head)
    const withFixture = built("fixture")
    expect(withDefault.startsWith("<!DOCTYPE html><html")).toBe(true)
    expect(withDefault).not.toContain("__goatly_body_")
    expect(withFixture.replace(`<noscript id="custom-html"></noscript>`, "")).toBe(withDefault)

    // the head: the preamble and the Head export, in the head – once
    const head = withDefault.slice(0, withDefault.indexOf("</head>"))
    expect(head).toContain(TITLE)
    expect(head).toContain(`<meta name="description" content="an extra page"`)
    expect(head).toContain(`<meta name="from-ssr" content="onRenderBody"/>`)
    expect(withDefault.split(TITLE)).toHaveLength(2)
    // the markup: as the page rendered it, also what looks like the renderer's own markers
    const body = withDefault.slice(withDefault.indexOf("</head>"))
    expect(body).toContain("<h1>Ünïcödé €😀 – <!-- -->server</h1>")
    expect(body).toContain(`<div id="tricky">${TRICKY}</div>`)
    expect(body).toContain(`<div id="pre-body"></div>`)
    expect(body).toContain(`id="hydration-probe"`)
    expect(body.endsWith("</body></html>")).toBe(true)
  })

  it("passes the markup to a html.js of the site", () => {
    const document = built("custom")
    expect(document.startsWith("<!DOCTYPE html><html")).toBe(true)
    expect(document).not.toContain("__goatly_body_")
    const length = Number(/data-body-length="(\d+)"/.exec(document)?.[1])
    const markup = `<div id="___gatsby">`
    const start = document.indexOf(markup) + markup.length
    const copy = document.indexOf(`</div><template id="copy">`, start)
    expect(copy).toBeGreaterThan(start)
    // (the length html.js saw is the markup's, and both copies are the markup)
    expect(copy - start).toBe(length)
    expect(
      document
        .slice(copy + `</div><template id="copy">`.length)
        .startsWith(document.slice(start, copy)),
    ).toBe(true)
    expect(document.slice(start, copy)).toContain(`<div id="tricky">${TRICKY}</div>`)
    expect(document.slice(0, document.indexOf("</head>"))).toContain(TITLE)
  })
})
