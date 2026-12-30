import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  fixture,
  newPage,
  redactFixtureCopy,
  stopProcess,
  waitForOutput,
  removeSite,
  freePort,
} from "./e2e-helpers"
import { patchRedactFile } from "../src/redact-patches"
import { redactFiles } from "../src/specifiers"

/**
 * Hydration mismatches with Redact, like React 19 (see src/redact-patches/hydration.ts):
 * attribute, className, style and dangerouslySetInnerHTML differences keep the server's DOM and
 * values, as does text inside an element with suppressHydrationWarning; other text differences and
 * structural differences re-create the DOM, and so do differences in a value with a useId id.
 * (Checked against the React 19 version of goatly with the same pages.)
 */

const SERVE = await freePort()
const DEVELOP = await freePort()

/** an inline script that remembers the server's elements (it runs before hydration) */
const remember = (ids: string[]) =>
  `<script dangerouslySetInnerHTML={{ __html: ${JSON.stringify(
    `window.__server={};for(const id of ${JSON.stringify(ids)})window.__server[id]=document.getElementById(id)`,
  )} }} />`

const KEPT_IDS = [
  "typed",
  "mail",
  "attr",
  "cls",
  "sty",
  "html",
  "sup-text",
  "sup-multi",
  "sup-empty",
  "sup-attr",
  "crlf",
  "btn",
]

const PAGES = {
  // differences React keeps (a click changes the props afterwards)
  "src/pages/hydration-kept.tsx": `
import { useState } from "react"
import { Link } from "gatsby"

const server = typeof window === "undefined"
const side = server ? "server" : "client"

export default function HydrationKept() {
  const [clicks, setClicks] = useState(0)
  const value = clicks ? "clicked " + clicks : side
  const color = clicks ? "rgb(0, 128, 0)" : server ? "rgb(255, 0, 0)" : "rgb(0, 0, 255)"
  return (
    <main>
      <input id="typed" />
      <script dangerouslySetInnerHTML={{ __html: 'document.getElementById("typed").value="typed"' }} />
      {/* ":R" in a value that is not a useId id */}
      <a id="mail" href={"mailto:Robin@example.com?subject=" + value}>mail</a>
      <p id="attr" title={value} data-side={side} hidden={!server}>attribute</p>
      <p id="cls" className={value}>className</p>
      <p id="sty" style={{ color }}>style</p>
      <div id="html" dangerouslySetInnerHTML={{ __html: "<b>" + value + "</b>" }} />
      <p id="sup-text" suppressHydrationWarning>{value}</p>
      <p id="sup-multi" suppressHydrationWarning>Rendered on the {value}</p>
      <p id="sup-empty" suppressHydrationWarning>{server ? "" : value}</p>
      <p id="sup-attr" suppressHydrationWarning title={value}>suppressed attribute</p>
      <p id="crlf">{"line one\\r\\nline two"}</p>
      <button id="btn" type="button" className={side} onClick={() => setClicks((c) => c + 1)}>
        clicks: {clicks}
      </button>
      <Link id="to-text" to="/hydration-text/">text</Link>
      ${remember(KEPT_IDS)}
    </main>
  )
}
`,
  // a text difference: React re-creates the DOM
  "src/pages/hydration-text.tsx": `
import { useState } from "react"
import { Link } from "gatsby"

const server = typeof window === "undefined"

export default function HydrationText() {
  const [clicks, setClicks] = useState(0)
  return (
    <main>
      <p id="text">{server ? "server" : "client"}</p>
      <button id="btn" type="button" onClick={() => setClicks((c) => c + 1)}>clicks: {clicks}</button>
      <Link id="to-kept" to="/hydration-kept/">kept</Link>
      ${remember(["text", "btn"])}
    </main>
  )
}
`,
  // another element: re-created (the attribute difference before it does not matter)
  "src/pages/hydration-structure.tsx": `
import { useState } from "react"

const server = typeof window === "undefined"

export default function HydrationStructure() {
  const [clicks, setClicks] = useState(0)
  return (
    <main>
      <div id="wrap" title={server ? "server" : "client"}>
        {server ? <span id="struct">server</span> : <em id="struct">client</em>}
      </div>
      <button id="btn" type="button" onClick={() => setClicks((c) => c + 1)}>clicks: {clicks}</button>
      ${remember(["wrap", "struct", "btn"])}
    </main>
  )
}
`,
  // useId calls only in the browser (motion's `layout`: MeasureLayout → usePresence → useId)
  // do not move later ids: they follow the tree, like React's (see src/redact-patches/use-id.ts)
  "src/components/lazy-id.tsx": `
import { useId } from "react"

export default function LazyId() {
  const id = useId()
  return (
    <p>
      <label id="lazy-label" htmlFor={id}>Lazy</label>
      <input id={id} />
    </p>
  )
}
`,
  "src/pages/hydration-id.tsx": `
import { lazy, Suspense, useEffect, useId, useState } from "react"

const LazyId = lazy(() => import("../components/lazy-id"))

const server = typeof window === "undefined"

function BrowserOnlyId() {
  if (!server) useId()
  return null
}

function MeasureLayout() {
  useId()
  useId()
  return null
}

function Layout({ children }: { children: any }) {
  return (
    <>
      {children}
      {!server && <MeasureLayout />}
    </>
  )
}

function Field({ name }: { name: string }) {
  const id = useId()
  const [found, setFound] = useState("?")
  useEffect(() => setFound(document.getElementById(id) ? "found" : "missing"), [id])
  return (
    <p>
      <label id={name + "-label"} htmlFor={id}>Name</label>
      <input id={id} />
      <span id={name + "-found"}>{found}</span>
    </p>
  )
}

export default function HydrationId() {
  return (
    <main>
      <BrowserOnlyId />
      <Layout><Field name="first" /></Layout>
      <Suspense fallback={null}>
        <BrowserOnlyId />
        <LazyId />
      </Suspense>
      <Field name="second" />
      ${remember(["first-label", "second-label", "lazy-label"])}
    </main>
  )
}
`,
  // a tree that differs (an array only in the browser): the id differs, and the DOM is re-created
  "src/pages/hydration-id-tree.tsx": `
import { useEffect, useId, useState } from "react"

const server = typeof window === "undefined"

function Field() {
  const id = useId()
  const [found, setFound] = useState("?")
  useEffect(() => setFound(document.getElementById(id) ? "found" : "missing"), [id])
  return (
    <p>
      <label id="label" htmlFor={id}>Name</label>
      <input id={id} />
      <span id="found">{found}</span>
    </p>
  )
}

export default function HydrationIdTree() {
  return <main>{server ? <Field /> : [<Field key="f" />]}</main>
}
`,
}

const ALL_IDS = [...KEPT_IDS, "text", "wrap", "struct"]

/** for each element of the page: whether it is the server's element, and its markup */
const state = (page: any) =>
  page.evaluate((ids: string[]) => {
    const w = window as any
    const out: Record<string, any> = {}
    for (const id of ids) {
      const el = document.getElementById(id) as any
      if (!el) continue
      out[id] = { kept: el === w.__server?.[id], html: el.outerHTML }
      if (id === "typed") out[id].value = el.value
      if (id === "sty") out[id].color = getComputedStyle(el).color
    }
    return out
  }, ALL_IDS)

/** the server's markup, as the browser serializes it */
const SERVER_MARKUP = {
  mail: '<a id="mail" href="mailto:Robin@example.com?subject=server">mail</a>',
  attr: '<p id="attr" title="server" data-side="server">attribute</p>',
  cls: '<p id="cls" class="server">className</p>',
  html: '<div id="html"><b>server</b></div>',
  "sup-text": '<p id="sup-text">server</p>',
  "sup-multi": '<p id="sup-multi">Rendered on the <!-- -->server</p>',
  "sup-empty": '<p id="sup-empty"></p>',
  "sup-attr": '<p id="sup-attr" title="server">suppressed attribute</p>',
  crlf: '<p id="crlf">line one\nline two</p>',
  btn: '<button id="btn" type="button" class="server">clicks: <!-- -->0</button>',
}

/** the page kept every server element with the server's values, and they work */
async function expectServerDomKept(page: any) {
  let s = await state(page)
  for (const id of KEPT_IDS) expect(s[id].kept, id).toBe(true)
  for (const [id, html] of Object.entries(SERVER_MARKUP)) expect(s[id].html, id).toBe(html)
  expect(s.sty.color).toBe("rgb(255, 0, 0)")
  expect(s.typed.value).toBe("typed")
  // the event handlers of the kept elements work; changed props are applied, unchanged ones stay
  await page.click("#btn")
  await expect.poll(() => page.textContent("#btn")).toBe("clicks: 1")
  s = await state(page)
  for (const id of KEPT_IDS) expect(s[id].kept, id).toBe(true)
  expect(s).toMatchObject({
    mail: { html: '<a id="mail" href="mailto:Robin@example.com?subject=clicked 1">mail</a>' },
    attr: { html: '<p id="attr" title="clicked 1" data-side="server">attribute</p>' },
    cls: { html: '<p id="cls" class="clicked 1">className</p>' },
    sty: { color: "rgb(0, 128, 0)" },
    html: { html: '<div id="html"><b>clicked 1</b></div>' },
    "sup-text": { html: '<p id="sup-text">clicked 1</p>' },
    "sup-multi": { html: '<p id="sup-multi">Rendered on the <!-- -->clicked 1</p>' },
    "sup-empty": { html: '<p id="sup-empty">clicked 1</p>' },
    "sup-attr": { html: '<p id="sup-attr" title="clicked 1">suppressed attribute</p>' },
    btn: { html: '<button id="btn" type="button" class="server">clicks: <!-- -->1</button>' },
    typed: { value: "typed" },
  })
}

/** the page re-created the element and renders the client's values */
async function expectRecreated(page: any, id: string, html: string) {
  const s = await state(page)
  expect(s[id]).toEqual({ kept: false, html })
  await page.click("#btn")
  await expect.poll(() => page.textContent("#btn")).toBe("clicks: 1")
}

describe("the hydration patch", () => {
  it("recognises values with a useId id (which still re-create the DOM), not other ':R'", () => {
    const abs = path.join(
      path.resolve(redactFiles(fixture).get("@tanstack/redact")!, "../../.."),
      "dist/dom/features/hydration/full.js",
    )
    const patched = patchRedactFile(abs, fs.readFileSync(abs, "utf8"))!
    const definition = /^const goatlyHasHydrationId = .*;$/m.exec(patched)![0]
    const hasId = new Function(`${definition}\nreturn goatlyHasHydrationId`)() as (
      v: unknown,
    ) => boolean
    for (const value of [
      ":R0",
      ":R0-label",
      "field-:R3",
      ":R1a :R2",
      ":Rz",
      "_R_0_",
      "_R_5b_-label",
      "field-_R_2H1_",
      "_R_1_ _R_2_",
    ])
      expect(hasId(value), value).toBe(true)
    for (const value of [
      "mailto:Robin@example.com",
      "Note:Read more",
      "Time:Remaining",
      ":r0",
      "R0",
      "_r_0_",
      "_R__",
      7,
      null,
    ])
      expect(hasId(value), String(value)).toBe(false)
  })
})

describe("e2e: Redact hydration mismatches (like React 19)", () => {
  let dir: string
  const read = (p: string) => fs.readFileSync(path.join(dir, "public", p), "utf8")

  beforeAll(() => {
    dir = redactFixtureCopy(PAGES)
    execFileSync(process.execPath, [coreBin, "build"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })
  afterAll(() => removeSite(dir))

  it("server-renders the server's values", () => {
    const html = read("hydration-kept/index.html")
    // (the browser parses the server's \r\n as \n)
    for (const markup of Object.values(SERVER_MARKUP))
      expect(html).toContain(markup.replaceAll("\n", "\r\n"))
    expect(html).toContain('<p id="sty" style="color:rgb(255, 0, 0);">style</p>')
    expect(html).not.toMatch(/suppresshydrationwarning/i)
  })

  describe.skipIf(!chromium)("in the browser (goatly serve)", () => {
    let server: ChildProcess
    let browser: any
    beforeAll(async () => {
      server = spawn(process.execPath, [coreBin, "serve", "-p", String(SERVE), "-H", "127.0.0.1"], {
        cwd: dir,
        stdio: "pipe",
      })
      await waitForOutput(server, "You can now view", "serve")
      browser = await chromium.launch()
    })
    afterAll(async () => {
      await browser?.close()
      await stopProcess(server)
    })

    const load = async (p: string) => {
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.goto(`http://127.0.0.1:${SERVE}${p}`)
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      return { page, errors }
    }

    it("keeps the server's DOM and values for attribute, style and inner HTML differences, and for text with suppressHydrationWarning", async () => {
      const { page, errors } = await load("/hydration-kept/")
      // the page around it was not re-created either
      expect(await page.evaluate(() => !!(window as any).__ssrNode?.isConnected)).toBe(true)
      await expectServerDomKept(page)
      // production builds report nothing
      expect(errors).toEqual([])
      await page.close()
    })

    it("re-creates the DOM for text differences (like React)", async () => {
      const { page, errors } = await load("/hydration-text/")
      await expectRecreated(page, "text", '<p id="text">client</p>')
      expect(errors).toEqual([])
      await page.close()
    })

    it("re-creates the DOM for structural differences", async () => {
      const { page, errors } = await load("/hydration-structure/")
      await expectRecreated(page, "struct", '<em id="struct">client</em>')
      expect((await state(page)).wrap.html).toBe(
        '<div id="wrap" title="client"><em id="struct">client</em></div>',
      )
      expect(errors).toEqual([])
      await page.close()
    })

    it("keeps the server's DOM when the browser calls useId more often (ids follow the tree, like React)", async () => {
      const html = read("hydration-id/index.html")
      const { page, errors } = await load("/hydration-id/")
      await expect.poll(() => page.textContent("#first-found")).toBe("found")
      await expect.poll(() => page.textContent("#second-found")).toBe("found")
      // (the lazy component suspends on the server: its boundary is rendered later)
      await page.waitForFunction(() => document.getElementById("lazy-label")?.getAttribute("for"))
      const s = await page.evaluate(() =>
        ["first", "second", "lazy"].map((name) => {
          const label = document.getElementById(name + "-label")!
          return {
            kept: label === (window as any).__server[name + "-label"],
            for: label.getAttribute("for"),
            input: label.nextElementSibling!.id,
          }
        }),
      )
      for (const field of s) {
        expect(field.kept).toBe(true)
        expect(field.for).toMatch(/^_R_[0-9a-v]+_$/)
        expect(field.input).toBe(field.for)
        expect(html).toContain(`for="${field.for}"`)
      }
      expect(new Set(s.map((field: { for: string | null }) => field.for)).size).toBe(3)
      expect(await page.evaluate(() => !!(window as any).__ssrNode?.isConnected)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })

    it("re-creates the DOM when useId ids differ (another tree in the browser)", async () => {
      const { page, errors } = await load("/hydration-id-tree/")
      // keeping the server's ids would leave the client's id pointing to nothing
      await expect.poll(() => page.textContent("#found")).toBe("found")
      const ids = await page.evaluate(() => [
        document.getElementById("label")!.getAttribute("for"),
        document.querySelector("#label + input")!.id,
      ])
      expect(ids[0]).toBe(ids[1])
      expect(read("hydration-id-tree/index.html")).not.toContain(`for="${ids[0]}"`)
      expect(errors).toEqual([])
      await page.close()
    })

    it("renders the client's values on client-side navigation, without a suppressHydrationWarning attribute", async () => {
      const { page, errors } = await load("/hydration-text/")
      await page.click("#to-kept")
      await page.waitForSelector("#sup-empty")
      const html = await page.evaluate(() => document.querySelector("main")!.innerHTML)
      expect(html).not.toMatch(/suppresshydrationwarning/i)
      const s = await state(page)
      expect(s).toMatchObject({
        mail: { html: '<a id="mail" href="mailto:Robin@example.com?subject=client">mail</a>' },
        attr: { html: '<p id="attr" title="client" data-side="client" hidden="">attribute</p>' },
        cls: { html: '<p id="cls" class="client">className</p>' },
        sty: { color: "rgb(0, 0, 255)" },
        html: { html: '<div id="html"><b>client</b></div>' },
        "sup-text": { html: '<p id="sup-text">client</p>' },
        "sup-multi": { html: '<p id="sup-multi">Rendered on the client</p>' },
        "sup-empty": { html: '<p id="sup-empty">client</p>' },
        "sup-attr": { html: '<p id="sup-attr" title="client">suppressed attribute</p>' },
        btn: { html: '<button id="btn" type="button" class="client">clicks: 0</button>' },
      })
      expect(errors).toEqual([])
      await page.close()
    })
  })

  describe("in develop", () => {
    let child: ChildProcess
    const base = `http://localhost:${DEVELOP}`
    beforeAll(async () => {
      child = spawn(process.execPath, [coreBin, "develop", "-p", String(DEVELOP)], {
        cwd: dir,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders the server's values (Node's module hooks)", async () => {
      const html = await (await fetch(`${base}/hydration-kept/`)).text()
      expect(html).toContain('<p id="attr" title="server" data-side="server">attribute</p>')
      expect(html).toContain('<p id="sup-empty"></p>')
    })

    it.skipIf(!chromium)("keeps the server's DOM and reports the differences", async () => {
      const browser = await chromium.launch()
      try {
        let { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`${base}/hydration-kept/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await expectServerDomKept(page)
        // one report per attribute (React reports them together); none for suppressed or equal
        // text
        const reported = errors.map(
          (e) =>
            /^error: (?:\[goatly\] hydration error )?Error: Hydration (?:attribute )?mismatch on (<\w+> for "\w+(-\w+)?")/.exec(
              e,
            )?.[1],
        )
        expect(reported).toEqual([
          '<a> for "href"',
          '<p> for "title"',
          '<p> for "data-side"',
          '<p> for "hidden"',
          '<p> for "className"',
          '<p> for "style"',
          '<div> for "dangerouslySetInnerHTML"',
          '<button> for "className"',
        ])
        expect(errors[0]).toContain("The server attribute is retained")
        expect(errors.find((e) => e.includes("dangerouslySetInnerHTML"))).toContain(
          "the server's value is kept",
        )
        await page.close()
        // a text difference is reported and re-created
        ;({ page, errors } = await newPage(browser, { warnings: true }))
        await page.goto(`${base}/hydration-text/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await expectRecreated(page, "text", '<p id="text">client</p>')
        expect(errors).toHaveLength(1)
        expect(errors[0]).toContain('Hydration text mismatch: expected "client" but found "server"')
      } finally {
        await browser.close()
      }
    })
  })
})
