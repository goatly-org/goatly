import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  coreDir,
  fixture,
  newPage,
  pkgDir,
  redactFixtureCopy,
  stopProcess,
  useRedactScript,
  waitForOutput,
  removeSite,
  freePort,
} from "./e2e-helpers"

/**
 * React 19 document metadata with Redact (@goatly/redact's patches,
 * src/redact-patches/document-metadata.ts): `<title>`, `<meta>` and `<link>` rendered by
 * components go into `<head>` – in the static HTML, when the page hydrates (the server's elements
 * are adopted) and on client navigation (added and removed) – while the `Head` export works as
 * before.
 */

const bin = coreBin
const SERVE = await freePort()
const DEVELOP = await freePort()
const HELMET = await freePort()
const BUN_DEVELOP = await freePort()
const hasBun = spawnSync("bun", ["--version"]).status === 0

const split = (html: string) => {
  const end = html.indexOf("</head>")
  return { head: html.slice(0, end), body: html.slice(end) }
}

describe("Redact's server renderer hoists document metadata like React 19", () => {
  // renders with the patched Redact (Node's module hooks, as in develop and Node code)
  const SCRIPT = `
${useRedactScript(fixture)}
const { createElement: h, Suspense } = await import("react")
const { renderToString, renderToPipeableStream } = await import("react-dom/server")
const out = {}
out.page = renderToString(h("main", null,
  h("title", null, "T"),
  h("meta", { name: "description", content: "d" }),
  h("link", { rel: "canonical", href: "/c" }),
  h("p", null, "a", h("meta", { name: "m", content: "x" }), "b"),
))
out.inPlace = renderToString(h("main", null,
  h("svg", null, h("title", null, "svg"), h("foreignObject", null, h("meta", { name: "fo", content: "1" }))),
  h("meta", { itemProp: "name", content: "i" }),
  h("link", { rel: "stylesheet", href: "/s.css" }),
  h("link", { rel: "icon", href: "" }),
  h("link", { rel: "preload", href: "/p.png", as: "image", onLoad() {} }),
  h("noscript", null, h("meta", { name: "ns", content: "1" })),
  h("base", { href: "/" }),
))
out.document = renderToString(h("html", null,
  h("head", null, h("meta", { charSet: "utf-8" }), h("title", null, "Doc")),
  h("body", null, h("meta", { name: "late", content: "l" }), h("p", null, "x")),
))
out.title = renderToString(h("div", null, h("title", null, "A", " | ", "B")))
let done = false
const ready = new Promise((resolve) => setTimeout(() => { done = true; resolve() }, 20))
function Late() {
  if (!done) throw ready
  return h("section", null, h("title", null, "Late"), "late")
}
out.stream = await new Promise((resolve, reject) => {
  const chunks = []
  const { pipe } = renderToPipeableStream(
    h("main", null, h(Suspense, { fallback: h("p", null, h("title", null, "Loading"), "loading") }, h(Late))),
    { onShellError: reject },
  )
  pipe({ write: (c) => void chunks.push(String(c)), end: () => resolve(chunks.join("")), destroy: reject })
})
// a boundary inside a fallback whose content resolves before or after the real content
const wait = (ms) => {
  let done = false, promise
  return function Wait({ children }) {
    if (!done) throw (promise ??= new Promise((resolve) => setTimeout(() => { done = true; resolve() }, ms)))
    return children
  }
}
for (const [name, outerMs, innerMs] of [["fallbackFirst", 40, 10], ["fallbackLater", 10, 40]]) {
  const Outer = wait(outerMs), Inner = wait(innerMs)
  out[name] = await new Promise((resolve, reject) => {
    const chunks = []
    const { pipe } = renderToPipeableStream(
      h("main", null, h(Suspense, {
        fallback: h("div", null, h(Suspense, { fallback: "…" }, h(Inner, null,
          h("title", null, "Fallback title"), h("meta", { name: "fallback-meta", content: "f" }), "in fallback",
        ))),
      }, h(Outer, null, h("title", null, "Real"), "real"))),
      { onShellError: reject },
    )
    pipe({ write: (c) => void chunks.push(String(c)), end: () => resolve(chunks.join("")), destroy: reject })
  })
}
console.log(JSON.stringify(out))
`
  let out: Record<string, string>
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-redact-metadata-"))
  afterAll(() => removeSite(tmp))
  beforeAll(() => {
    const script = path.join(tmp, "render.mjs")
    fs.writeFileSync(script, SCRIPT)
    const run = spawnSync(process.execPath, [script], { cwd: fixture, encoding: "utf8" })
    expect(run.stderr).toBe("")
    out = JSON.parse(run.stdout)
  })

  it("writes <title>, <meta> and <link> before the markup of a root that is not the document", () => {
    expect(out.page).toBe(
      '<title>T</title><meta name="description" content="d"/><link rel="canonical" href="/c"/>' +
        '<meta name="m" content="x"/><main><p>a<!-- -->b</p></main>',
    )
  })

  it("leaves what React does not hoist in place", () => {
    // inside <svg> (except <foreignObject>), with itemProp, stylesheets without a precedence, links
    // without an href or with onLoad, <noscript> content, <base>
    expect(out.inPlace).toBe(
      '<meta name="fo" content="1"/><main><svg><title>svg</title><foreignObject></foreignObject></svg>' +
        '<meta itemprop="name" content="i"/><link rel="stylesheet" href="/s.css"/><link rel="icon" href=""/>' +
        '<link rel="preload" href="/p.png" as="image"/><noscript><meta name="ns" content="1"/></noscript>' +
        '<base href="/"/></main>',
    )
  })

  it("puts the metadata of the body at the end of a document's <head>", () => {
    expect(out.document).toBe(
      '<!DOCTYPE html><html><head><meta charset="utf-8"/><title>Doc</title><meta name="late" content="l"/>' +
        "</head><body><p>x</p></body></html>",
    )
  })

  it("writes the text of a <title> with several children without separators", () => {
    expect(out.title).toBe("<title>A | B</title><div></div>")
  })

  it("leaves out the metadata of a fallback and writes a boundary's own before its content", () => {
    expect(out.stream).not.toContain("Loading")
    expect(out.stream).toMatch(
      /<title>Late<\/title><div hidden id="S:\d+"><section>late<\/section>/,
    )
  })

  it("leaves out the metadata of a boundary inside a fallback, whenever it resolves", () => {
    for (const html of [out.fallbackFirst, out.fallbackLater]) {
      expect(html).toContain("in fallback") // the boundary is streamed
      expect(html).not.toContain("Fallback title")
      expect(html).not.toContain("fallback-meta")
      expect(html).toMatch(/<title>Real<\/title><div hidden id="S:\d+">real<\/div>/)
    }
  })

  it.runIf(hasBun)("renders the same when Bun loads Redact", () => {
    const run = spawnSync("bun", ["--bun", path.join(tmp, "render.mjs")], {
      cwd: fixture,
      encoding: "utf8",
    })
    expect(run.stderr).toBe("")
    expect(JSON.parse(run.stdout)).toEqual(out)
  })
})

/** pages of the fixture copy */
const LINKS = `<nav>
        <Link id="to-a" to="/meta-a/">A</Link> <Link id="to-b" to="/meta-b/">B</Link>{" "}
        <Link id="to-mix" to="/meta-mix/">Mix</Link> <Link id="to-lazy" to="/meta-lazy/">Lazy</Link>
      </nav>`

const PAGES: Record<string, string> = {
  "src/pages/meta-a.tsx": `import { Link } from "gatsby"

export default function MetaA() {
  return (
    <main>
      <title>Meta A</title>
      <meta name="description" content="Description A" />
      <link rel="canonical" href="https://example.com/meta-a/" />
      <p id="text">Hello<meta name="inline-meta" content="x" />World</p>
      <svg id="icon"><title>svg title</title></svg>
      <meta itemProp="name" content="item" />
      <script
        id="meta-probe"
        dangerouslySetInnerHTML={{
          __html: 'window.__ssrMeta=[...document.head.querySelectorAll("title,meta[name=description],link[rel=canonical],meta[name=inline-meta]")]',
        }}
      />
      ${LINKS}
    </main>
  )
}
`,
  "src/pages/meta-b.tsx": `import { Link } from "gatsby"

export default function MetaB() {
  return (
    <main>
      <title>Meta B</title>
      <meta name="description" content="Description B" />
      ${LINKS}
    </main>
  )
}
`,
  // metadata of the component and a Head export
  "src/pages/meta-mix.tsx": `import { Link } from "gatsby"

export default function MetaMix() {
  return (
    <main>
      <title>Component title</title>
      <meta name="component-meta" content="c" />
      ${LINKS}
    </main>
  )
}

export const Head = () => (
  <>
    <title>Head title</title>
    <meta name="description" content="Head description" />
  </>
)
`,
  "src/components/meta-lazy-panel.tsx": `export default function MetaLazyPanel() {
  return (
    <section id="meta-lazy-panel">
      <title>Lazy title</title>
      <meta name="description" content="Lazy description" />
      lazy
    </section>
  )
}
`,
  "src/pages/meta-lazy.tsx": `import { lazy, Suspense } from "react"
import { Link } from "gatsby"

const MetaLazyPanel = lazy(() => import("../components/meta-lazy-panel"))

export default function MetaLazy() {
  return (
    <main>
      <Suspense fallback={<p id="meta-lazy-fallback"><title>Loading</title>loading</p>}>
        <MetaLazyPanel />
      </Suspense>
      ${LINKS}
    </main>
  )
}
`,
  // the browser renders a different text before the metadata: Redact re-creates the page
  "src/pages/meta-mismatch.tsx": `import { Link } from "gatsby"

function Differs() {
  return <p id="differs">{typeof window === "undefined" ? "server" : "browser"}</p>
}

export default function MetaMismatch() {
  return (
    <main>
      <Differs />
      <title>Mismatch title</title>
      <meta name="description" content="Mismatch description" />
      <link rel="canonical" href="https://example.com/meta-mismatch/" />
      ${LINKS}
    </main>
  )
}
`,
  // a <title> only the browser renders, next to the Head export's
  "src/pages/meta-client.tsx": `import { Link } from "gatsby"

export default function MetaClient() {
  return (
    <main>
      {typeof window !== "undefined" && <title>Client title</title>}
      ${LINKS}
    </main>
  )
}

export const Head = () => <title>Head title</title>
`,
  // a <title> with several children: the server writes one text, the browser has one per child
  "src/pages/meta-parts.tsx": `import { useState } from "react"
import { Link } from "gatsby"

export default function MetaParts() {
  const [name, setName] = useState("Parts")
  return (
    <main>
      <title>{name} | Site</title>
      <script
        id="meta-probe"
        dangerouslySetInnerHTML={{ __html: 'window.__ssrTitle=document.querySelector("title")' }}
      />
      <button id="rename" onClick={() => setName("Renamed")}>rename</button>
      ${LINKS}
    </main>
  )
}
`,
  // ... and its first text differs in the browser
  "src/pages/meta-parts-differ.tsx": `import { Link } from "gatsby"

export default function MetaPartsDiffer() {
  return (
    <main>
      <title>{typeof window === "undefined" ? "Server" : "Browser"} | Site</title>
      ${LINKS}
    </main>
  )
}
`,
  // ... and the browser renders less of it
  "src/pages/meta-parts-fewer.tsx": `import { Link } from "gatsby"

export default function MetaPartsFewer() {
  return (
    <main>
      <title>Fewer{typeof window === "undefined" ? " | Site" : null}</title>
      ${LINKS}
    </main>
  )
}
`,
  // a <title> with suppressHydrationWarning whose text differs: the browser's is used, no error
  "src/pages/meta-shw-empty.tsx": `import { Link } from "gatsby"

export default function MetaShwEmpty() {
  return (
    <main>
      <title suppressHydrationWarning>{typeof window === "undefined" ? "" : "Client only"}</title>
      ${LINKS}
    </main>
  )
}
`,
  "src/pages/meta-shw-prefix.tsx": `import { Link } from "gatsby"

export default function MetaShwPrefix() {
  return (
    <main>
      <title suppressHydrationWarning>{typeof window === "undefined" ? "Shorter text" : "Shorter"}</title>
      ${LINKS}
    </main>
  )
}
`,
  // React.lazy outside any Suspense boundary: hydration suspends at the root and is retried
  "src/components/meta-retry-panel.tsx": `export default function MetaRetryPanel() {
  return <section id="meta-retry-panel">panel</section>
}
`,
  "src/pages/meta-retry.tsx": `import { lazy } from "react"
import { Link } from "gatsby"

const MetaRetryPanel = lazy(() => import("../components/meta-retry-panel"))

export default function MetaRetry() {
  return (
    <main>
      <title>{"Retry"} | Site</title>
      <meta name="description" content="Retry description" />
      <link rel="canonical" href="https://example.com/meta-retry/" />
      <script
        id="meta-probe"
        dangerouslySetInnerHTML={{
          __html: 'window.__ssrMeta=[...document.head.querySelectorAll("title,meta[name=description],link[rel=canonical]")]',
        }}
      />
      <MetaRetryPanel />
      ${LINKS}
    </main>
  )
}
`,
  // metas named like html.js's viewport and a plugin's (onRenderBody), with other content
  "src/pages/meta-viewport.tsx": `import { Link } from "gatsby"

export default function MetaViewport() {
  return (
    <main>
      <meta name="viewport" content="width=500" />
      <meta name="from-ssr" content="page" />
      <script
        id="meta-probe"
        dangerouslySetInnerHTML={{
          __html: 'window.__staticMeta=[...document.head.querySelectorAll("meta[name=viewport],meta[name=from-ssr]")].filter((e)=>!/width=500|page/.test(e.content))',
        }}
      />
      ${LINKS}
    </main>
  )
}
`,
  // no metadata of its own; a static <title> in <head> (onPreRenderHTML, see gatsby-ssr.tsx)
  "src/pages/meta-static.tsx": `import { Link } from "gatsby"

export default function MetaStatic() {
  return (
    <main>
      <Link id="to-equal" to="/meta-equal/">Equal</Link>
      ${LINKS}
    </main>
  )
}
`,
  // the same <meta>/<link> as html.js and onRenderBody, and a <title>
  "src/pages/meta-equal.tsx": `import { Link } from "gatsby"

export default function MetaEqual() {
  return (
    <main>
      <title>Equal</title>
      <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
      <meta name="from-ssr" content="onRenderBody" />
      <link rel="icon" href="/icon.svg" />
      <Link id="to-static" to="/meta-static/">Static</Link>
      ${LINKS}
    </main>
  )
}
`,
  // rendered by a replaceRenderer with renderToString (see gatsby-ssr.tsx below)
  "src/pages/meta-replace.tsx": `import { Link } from "gatsby"

export default function MetaReplace() {
  return (
    <main>
      <title>Replace title</title>
      <meta name="description" content="Replace description" />
      ${LINKS}
    </main>
  )
}
`,
  "gatsby-ssr.tsx": `import { renderToString } from "react-dom/server"
${fs.readFileSync(path.join(fixture, "gatsby-ssr.tsx"), "utf8")}
export const replaceRenderer: GatsbySSR["replaceRenderer"] = ({ bodyComponent, replaceBodyHTMLString, pathname }) => {
  if (pathname === "/meta-replace/") replaceBodyHTMLString(renderToString(bodyComponent as any))
}
export const onPreRenderHTML: GatsbySSR["onPreRenderHTML"] = ({ pathname, getHeadComponents, replaceHeadComponents }) => {
  if (pathname === "/meta-static/")
    replaceHeadComponents([<title key="static-title">Static</title>, ...(getHeadComponents() as any[])])
}
`,
}

/** the metadata elements in the browser: where they are, what the title is */
function metadata(page: any) {
  return page.evaluate(() => {
    const SELECTOR =
      'title, meta[name="description"], link[rel="canonical"], meta[name="inline-meta"], meta[name="component-meta"]'
    const list = (root: ParentNode) =>
      [...root.querySelectorAll(SELECTOR)]
        .filter((e) => !e.closest("svg"))
        .map((e) => e.outerHTML.replace(/ data-gatsby-head="true"/, " [head-export]"))
    return {
      title: document.title,
      head: list(document.head),
      body: list(document.body),
      svgTitle: document.querySelector("#icon title")?.textContent ?? null,
    }
  })
}

/** the server-rendered DOM of the page survived hydration */
const hydrated = (page: any) =>
  page.evaluate(() => {
    const w = window as any
    return !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
  })

const META_A = [
  "<title>Meta A</title>",
  '<meta name="description" content="Description A">',
  '<link rel="canonical" href="https://example.com/meta-a/">',
  '<meta name="inline-meta" content="x">',
]
const META_B = ["<title>Meta B</title>", '<meta name="description" content="Description B">']

describe("e2e: document metadata with Redact", () => {
  let dir: string
  const read = (p: string) => fs.readFileSync(path.join(dir, "public", p), "utf8")

  beforeAll(() => {
    dir = redactFixtureCopy(PAGES)
    execFileSync(process.execPath, [bin, "build"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })
  afterAll(() => {
    if (dir) removeSite(dir)
  })

  it("puts the metadata of components into <head> in the static HTML", () => {
    const { head, body } = split(read("meta-a/index.html"))
    for (const tag of [
      "<title>Meta A</title>",
      '<meta name="description" content="Description A"/>',
      '<link rel="canonical" href="https://example.com/meta-a/"/>',
      '<meta name="inline-meta" content="x"/>',
    ]) {
      expect(head).toContain(tag)
      expect(body).not.toContain(tag)
    }
    expect(body).not.toMatch(/<title>Meta A|name="description"|rel="canonical"/)
    // text around a hoisted element stays apart; what React does not hoist stays in place
    expect(body).toContain('<p id="text">Hello<!-- -->World</p>')
    expect(body).toContain('<svg id="icon"><title>svg title</title></svg>')
    expect(body).toContain('<meta itemprop="name" content="item"/>')
    // before the stylesheets, where React's preamble goes too
    expect(head.indexOf("<title>Meta A</title>")).toBeLessThan(head.indexOf('rel="stylesheet"'))
  })

  it("keeps the Head export as it is, after the component's metadata", () => {
    const { head, body } = split(read("meta-mix/index.html"))
    expect(head).toContain('<meta name="component-meta" content="c"/>')
    expect(head).toContain(
      '<meta name="description" content="Head description" data-gatsby-head="true"/>',
    )
    // the component's title comes first, so it is document.title
    expect(head.match(/<title[^>]*>[^<]*<\/title>/g)).toEqual([
      "<title>Component title</title>",
      '<title data-gatsby-head="true">Head title</title>',
    ])
    expect(body).not.toContain("<title")
  })

  it("puts the metadata of suspended content into <head>, not the fallback's", () => {
    const html = read("meta-lazy/index.html")
    const { head, body } = split(html)
    expect(head).toContain("<title>Lazy title</title>")
    expect(head).toContain('<meta name="description" content="Lazy description"/>')
    expect(body).toMatch(/<!--\$\d+--><section id="meta-lazy-panel">lazy<\/section><!--\/\$-->/)
    expect(html).not.toContain("Loading")
    expect(html).not.toContain('<div hidden id="S:')
  })

  it("puts the metadata into <head> with a replaceRenderer (renderToString)", () => {
    const { head, body } = split(read("meta-replace/index.html"))
    expect(head).toContain("<title>Replace title</title>")
    expect(head).toContain('<meta name="description" content="Replace description"/>')
    expect(body).not.toMatch(/<title|name="description"/)
    expect(body).toContain('<div id="___gatsby"><div class="theme">')
  })

  describe.skipIf(!chromium)("in the browser", () => {
    let server: ChildProcess
    let browser: any
    const url = (p: string) => `http://127.0.0.1:${SERVE}${p}`

    beforeAll(async () => {
      server = spawn(process.execPath, [bin, "serve", "-p", String(SERVE), "-H", "127.0.0.1"], {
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
      await page.goto(url(p))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      return { page, errors }
    }
    const navigate = async (page: any, link: string, title: string) => {
      await page.click(link)
      await expect.poll(async () => (await metadata(page)).title).toBe(title)
    }

    it("adopts the server's elements when the page hydrates", async () => {
      const { page, errors } = await load("/meta-a/")
      expect(await hydrated(page)).toBe(true)
      const state = await metadata(page)
      expect(state.title).toBe("Meta A")
      expect(state.head).toEqual(META_A)
      expect(state.body).toEqual([])
      expect(state.svgTitle).toBe("svg title")
      // the same elements the HTML parser created
      expect(
        await page.evaluate(() => {
          const w = window as any
          return (
            w.__ssrMeta.length === 4 &&
            w.__ssrMeta.every((e: Element) => e.isConnected && e.parentNode === document.head)
          )
        }),
      ).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })

    it("adds and removes the metadata on client navigation", async () => {
      const { page, errors } = await load("/meta-a/")
      await page.evaluate(() => ((window as any).__noReload = true))
      await navigate(page, "#to-b", "Meta B")
      let state = await metadata(page)
      expect(state.head).toEqual(META_B)
      expect(state.body).toEqual([])
      // client-rendered: the same as the server's
      await navigate(page, "#to-a", "Meta A")
      state = await metadata(page)
      expect(state.head).toEqual(expect.arrayContaining(META_A))
      expect(state.head).toHaveLength(META_A.length)
      expect(state.body).toEqual([])
      expect(state.svgTitle).toBe("svg title")
      await page.goBack()
      await expect.poll(async () => (await metadata(page)).head).toEqual(META_B)
      expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })

    it("keeps the Head export working next to the component's metadata", async () => {
      const { page, errors } = await load("/meta-mix/")
      expect(await hydrated(page)).toBe(true)
      expect(await metadata(page)).toMatchObject({
        title: "Component title",
        head: [
          "<title>Component title</title>",
          '<meta name="component-meta" content="c">',
          '<meta name="description" content="Head description" [head-export]>',
          "<title [head-export]>Head title</title>",
        ],
        body: [],
      })
      await navigate(page, "#to-b", "Meta B")
      expect((await metadata(page)).head).toEqual(META_B)
      // a client-rendered component title goes before the Head export's (document.title)
      await navigate(page, "#to-mix", "Component title")
      const state = await metadata(page)
      expect(state.head).toEqual(
        expect.arrayContaining([
          "<title>Component title</title>",
          '<meta name="component-meta" content="c">',
          '<meta name="description" content="Head description" [head-export]>',
          "<title [head-export]>Head title</title>",
        ]),
      )
      expect(state.head).toHaveLength(4)
      expect(errors).toEqual([])
      await page.close()
    })

    it("does not take the Head export's elements for a component's", async () => {
      const { page, errors } = await load("/meta-client/")
      expect(await hydrated(page)).toBe(true)
      await expect.poll(async () => (await metadata(page)).title).toBe("Client title")
      expect(await metadata(page)).toMatchObject({
        head: ["<title>Client title</title>", "<title [head-export]>Head title</title>"],
        body: [],
      })
      await navigate(page, "#to-b", "Meta B")
      expect((await metadata(page)).head).toEqual(META_B)
      expect(errors).toEqual([])
      await page.close()
    })

    it("hydrates the metadata of suspended content", async () => {
      const { page, errors } = await load("/meta-lazy/")
      expect(await hydrated(page)).toBe(true)
      expect(await metadata(page)).toMatchObject({
        title: "Lazy title",
        head: ["<title>Lazy title</title>", '<meta name="description" content="Lazy description">'],
        body: [],
      })
      await navigate(page, "#to-b", "Meta B")
      expect((await metadata(page)).head).toEqual(META_B)
      expect(errors).toEqual([])
      await page.close()
    })

    it("hydrates the metadata of a replaceRenderer page", async () => {
      const { page, errors } = await load("/meta-replace/")
      expect(await hydrated(page)).toBe(true)
      expect((await metadata(page)).head).toEqual([
        "<title>Replace title</title>",
        '<meta name="description" content="Replace description">',
      ])
      expect(errors).toEqual([])
      await page.close()
    })

    it("has no duplicates when a hydration mismatch re-creates the page", async () => {
      const { page } = await load("/meta-mismatch/")
      await expect.poll(() => page.textContent("#differs")).toBe("browser")
      const META = [
        "<title>Mismatch title</title>",
        '<meta name="description" content="Mismatch description">',
        '<link rel="canonical" href="https://example.com/meta-mismatch/">',
      ]
      expect(await metadata(page)).toMatchObject({ title: "Mismatch title", head: META, body: [] })
      // and the server's elements do not stay behind
      await navigate(page, "#to-b", "Meta B")
      expect((await metadata(page)).head).toEqual(META_B)
      await page.close()
    })

    it("adopts the server's elements when hydration suspends at the root and is retried", async () => {
      const { page, errors } = await load("/meta-retry/")
      await page.waitForSelector("#meta-retry-panel")
      expect(await hydrated(page)).toBe(true)
      const META = [
        "<title>Retry | Site</title>",
        '<meta name="description" content="Retry description">',
        '<link rel="canonical" href="https://example.com/meta-retry/">',
      ]
      expect(await metadata(page)).toMatchObject({ title: "Retry | Site", head: META, body: [] })
      // the elements the HTML parser created, no copies next to them
      expect(
        await page.evaluate(() => {
          const w = window as any
          return (
            w.__ssrMeta.length === 3 &&
            w.__ssrMeta.every((e: Element) => e.isConnected && e.parentNode === document.head)
          )
        }),
      ).toBe(true)
      // the component unmounts: none of them stay behind
      await navigate(page, "#to-b", "Meta B")
      expect((await metadata(page)).head).toEqual(META_B)
      expect(errors).toEqual([])
      await page.close()
    })

    it("hydrates a <title> with several children", async () => {
      const { page, errors } = await load("/meta-parts/")
      expect(await hydrated(page)).toBe(true)
      expect(await metadata(page)).toMatchObject({
        title: "Parts | Site",
        head: ["<title>Parts | Site</title>"],
        body: [],
      })
      expect(
        await page.evaluate(() => (window as any).__ssrTitle === document.querySelector("title")),
      ).toBe(true)
      await page.click("#rename")
      await expect.poll(async () => (await metadata(page)).title).toBe("Renamed | Site")
      expect((await metadata(page)).head).toEqual(["<title>Renamed | Site</title>"])
      await navigate(page, "#to-b", "Meta B")
      expect((await metadata(page)).head).toEqual(META_B)
      expect(errors).toEqual([])
      await page.close()
    })

    it("hydrates a <title> whose children differ in the browser (fixed in place)", async () => {
      for (const [p, title] of [
        ["/meta-parts-differ/", "Browser | Site"],
        ["/meta-parts-fewer/", "Fewer"],
        // suppressHydrationWarning: the browser's text too (React sets a hoisted title's text)
        ["/meta-shw-empty/", "Client only"],
        ["/meta-shw-prefix/", "Shorter"],
      ]) {
        const { page } = await load(p)
        expect(await hydrated(page), p).toBe(true)
        expect(await metadata(page), p).toMatchObject({
          title,
          head: [`<title>${title}</title>`],
          body: [],
        })
        await navigate(page, "#to-b", "Meta B")
        expect((await metadata(page)).head, p).toEqual(META_B)
        await page.close()
      }
    })

    it("adopts the component's <meta>, not html.js's or a plugin's with the same name", async () => {
      const { page, errors } = await load("/meta-viewport/")
      expect(await hydrated(page)).toBe(true)
      const metas = () =>
        page.evaluate(() => {
          const w = window as any
          return {
            staticKept:
              w.__staticMeta.length === 2 && w.__staticMeta.every((e: Element) => e.isConnected),
            head: [
              ...document.head.querySelectorAll("meta[name=viewport], meta[name=from-ssr]"),
            ].map((e) => e.outerHTML),
          }
        })
      const STATIC = [
        '<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">',
        '<meta name="from-ssr" content="onRenderBody">',
      ]
      const state = await metas()
      expect(state.staticKept).toBe(true)
      expect(state.head).toEqual(
        expect.arrayContaining([
          ...STATIC,
          '<meta name="viewport" content="width=500">',
          '<meta name="from-ssr" content="page">',
        ]),
      )
      expect(state.head).toHaveLength(4)
      // the component unmounts: its metas go, html.js's and the plugin's stay
      await navigate(page, "#to-b", "Meta B")
      expect(await metas()).toEqual({ staticKept: true, head: STATIC })
      expect(errors).toEqual([])
      await page.close()
    })

    it("keeps the page's own <title>, <meta> and <link> when a component mounts and unmounts equal ones", async () => {
      const { page, errors } = await load("/meta-static/")
      const own = () =>
        page.evaluate(() => {
          const w = window as any
          w.__own ??= [
            ...document.head.querySelectorAll(
              'title, meta[name="viewport"], meta[name="from-ssr"], link[rel="icon"]',
            ),
          ]
          return {
            kept: w.__own.length === 4 && w.__own.every((e: Element) => e.isConnected),
            head: [
              ...document.head.querySelectorAll(
                'title, meta[name="viewport"], meta[name="from-ssr"], link[rel="icon"]',
              ),
            ].map((e) => e.outerHTML),
          }
        })
      const OWN = [
        '<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">',
        '<link rel="icon" href="/icon.svg">',
        '<meta name="from-ssr" content="onRenderBody">',
        "<title>Static</title>",
      ]
      expect((await own()).head.toSorted()).toEqual(OWN.toSorted())
      expect(await page.evaluate(() => document.title)).toBe("Static")
      await page.evaluate(() => ((window as any).__noReload = true))
      // client-rendered: the component's elements are added next to the page's (like React)
      await navigate(page, "#to-equal", "Equal")
      let state = await own()
      expect(state.kept).toBe(true)
      expect(state.head.toSorted()).toEqual(
        [...OWN, ...OWN.slice(0, 3), "<title>Equal</title>"].toSorted(),
      )
      // ... and removed again, the page's stay
      await navigate(page, "#to-static", "Static")
      state = await own()
      expect(state.kept).toBe(true)
      expect(state.head.toSorted()).toEqual(OWN.toSorted())
      expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })
  })

  describe("in develop", () => {
    let child: ChildProcess
    const base = `http://localhost:${DEVELOP}`
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP)], {
        cwd: dir,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders the metadata into <head> (Node's module hooks)", async () => {
      const { head, body } = split(await (await fetch(`${base}/meta-a/`)).text())
      expect(head).toContain("<title>Meta A</title>")
      expect(head).toContain('<meta name="description" content="Description A"/>')
      expect(head).toContain('<link rel="canonical" href="https://example.com/meta-a/"/>')
      expect(body).not.toMatch(/<title>Meta A|name="description"|rel="canonical"/)
    })

    it.skipIf(!chromium)("hydrates and updates the metadata without warnings", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`${base}/meta-a/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await hydrated(page)).toBe(true)
        expect(await metadata(page)).toMatchObject({ title: "Meta A", head: META_A, body: [] })
        await page.click("#to-b")
        await expect.poll(async () => (await metadata(page)).head).toEqual(META_B)
        await page.click("#to-a")
        await expect.poll(async () => (await metadata(page)).title).toBe("Meta A")
        expect((await metadata(page)).head).toHaveLength(META_A.length)
        expect((await metadata(page)).body).toEqual([])
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })

    it.skipIf(!chromium)(
      "hydrates a <title> with several children, one with suppressHydrationWarning, a retried hydration and a <meta> named like html.js's without errors",
      async () => {
        const browser = await chromium.launch()
        try {
          for (const [p, title] of [
            ["/meta-parts/", "Parts | Site"],
            // suppressHydrationWarning: the browser's text, without a hydration error
            ["/meta-shw-empty/", "Client only"],
            ["/meta-shw-prefix/", "Shorter"],
            ["/meta-retry/", "Retry | Site"],
            ["/meta-viewport/", ""],
          ] as const) {
            const { page, errors } = await newPage(browser, { warnings: true })
            await page.goto(`${base}${p}`)
            await page.waitForFunction(() => (window as any).__initialClientRender === true)
            if (p === "/meta-retry/") await page.waitForSelector("#meta-retry-panel")
            expect(await hydrated(page), p).toBe(true)
            const state = await metadata(page)
            expect(state.title, p).toBe(title)
            expect(
              state.head.filter((e: string) => e.startsWith("<title")),
              p,
            ).toEqual(title ? [`<title>${title}</title>`] : [])
            expect(errors, p).toEqual([])
            await page.close()
          }
        } finally {
          await browser.close()
        }
      },
    )

    it.skipIf(!chromium)("updates the metadata with Fast Refresh", async () => {
      const file = path.join(dir, "src/pages/meta-b.tsx")
      const original = fs.readFileSync(file, "utf8")
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`${base}/meta-b/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await page.evaluate(() => ((window as any).__noReload = true))
        fs.writeFileSync(
          file,
          original
            .replace("<title>Meta B</title>", "<title>Meta B edited</title>")
            .replace('content="Description B"', 'content="Description B edited"'),
        )
        await expect.poll(async () => (await metadata(page)).title).toBe("Meta B edited")
        expect(await metadata(page)).toMatchObject({
          head: [
            "<title>Meta B edited</title>",
            '<meta name="description" content="Description B edited">',
          ],
          body: [],
        })
        expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
        expect(errors).toEqual([])
      } finally {
        fs.writeFileSync(file, original)
        await browser.close()
      }
    })
  })

  describe.runIf(hasBun)("in develop with Bun", () => {
    let child: ChildProcess
    beforeAll(async () => {
      child = spawn("bun", ["--bun", bin, "develop", "-p", String(BUN_DEVELOP)], {
        cwd: dir,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server (Bun)")
    })
    afterAll(() => stopProcess(child))

    it("server-renders the metadata into <head> (Bun's loader)", async () => {
      const html = await (await fetch(`http://localhost:${BUN_DEVELOP}/meta-a/`)).text()
      const { head, body } = split(html)
      expect(head).toContain("<title>Meta A</title>")
      expect(head).toContain('<link rel="canonical" href="https://example.com/meta-a/"/>')
      expect(body).not.toMatch(/<title>Meta A|name="description"|rel="canonical"/)
    })
  })
})

/**
 * react-helmet-async 3 renders native <title>/<meta>/<link> elements when React reports version
 * 19 (Redact does), and leaves hoisting them to React. A separate npm site (it needs the registry,
 * or npm's cache; skipped on network errors) that links goatly and @goatly/redact of
 * the workspace (npm does not install their workspace: dependencies).
 */
describe("e2e: react-helmet-async 3 with Redact", () => {
  let dir: string
  let installed = false
  /** why the tests are skipped when react-helmet-async could not be installed */
  let notInstalled: string | undefined
  let server: ChildProcess | undefined
  let browser: any

  const helmetPage = (
    name: string,
    other: string,
    extra = "",
  ) => `import { Helmet } from "react-helmet-async"
import { Link } from "gatsby"

export default function Page() {
  return (
    <main>
      <Helmet>
        <title>Helmet ${name}</title>
        <meta name="description" content="Helmet ${name} description" />
        ${extra}
      </Helmet>
      <h1 id="ssr-marker">${name}</h1>
      <Link id="to-other" to="${other}">other</Link>
    </main>
  )
}
`

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-redact-helmet-"))
    const files: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "helmet-site",
        private: true,
        type: "module",
        dependencies: {
          "@tanstack/redact": "0.5.11",
          "react-helmet-async": "3.1.0",
        },
      }),
      "gatsby-config.mjs": `import { redact } from "@goatly/redact"

export default { renderer: redact() }
`,
      "src/pages/index.tsx": helmetPage(
        "home",
        "/other/",
        '<link rel="canonical" href="https://example.com/" />',
      ),
      "src/pages/other.tsx": helmetPage("other", "/"),
      "gatsby-ssr.jsx": `export const onRenderBody = ({ setPostBodyComponents }) => {
  setPostBodyComponents([
    <script key="probe" dangerouslySetInnerHTML={{ __html: 'window.__ssrNode=document.getElementById("ssr-marker");window.__ssrTitle=document.querySelector("title")' }} />,
  ])
}
`,
      "gatsby-browser.jsx": `export const onInitialClientRender = () => {
  window.__initialClientRender = true
}
`,
    }
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    const npmArgs = ["install", "--no-audit", "--no-fund", "--legacy-peer-deps", "--prefer-offline"]
    const npmOptions = { cwd: dir, encoding: "utf8", timeout: 180_000 } as const
    // on Windows npm is npm.cmd, which Node only runs through a shell (the arguments are plain words)
    const install =
      process.platform === "win32"
        ? spawnSync(`npm ${npmArgs.join(" ")}`, { ...npmOptions, shell: true })
        : spawnSync("npm", npmArgs, npmOptions)
    if (install.status !== 0) {
      const output = `${install.stdout}${install.stderr}${install.error ?? ""}`
      // only without the network (npm's cache did not have the packages either)
      const offline = /ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED/
      if (offline.test(output)) {
        const reason = output
          .split("\n")
          .find((line) => offline.test(line))!
          .trim()
        notInstalled = `react-helmet-async could not be installed: ${reason}`
        // in every run, CI's included: the default reporter lists a skipped test and its note only
        // for a single file in a terminal, and silent: "passed-only" holds back the console output
        // of a passing suite
        process.stderr.write(`${notInstalled} (its tests are skipped)\n`)
        return
      }
      throw new Error(`npm install failed:\n${output}`)
    }
    // the workspace packages (after npm install, which would remove them)
    // (junctions on Windows, which need no symlink privilege; the type is ignored elsewhere)
    fs.symlinkSync(coreDir, path.join(dir, "node_modules/gatsby"), "junction")
    fs.mkdirSync(path.join(dir, "node_modules/@goatly"), { recursive: true })
    fs.symlinkSync(pkgDir, path.join(dir, "node_modules/@goatly/redact"), "junction")
    installed = true
    execFileSync(process.execPath, [bin, "build"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
    if (!chromium) return
    server = spawn(process.execPath, [bin, "serve", "-p", String(HELMET), "-H", "127.0.0.1"], {
      cwd: dir,
      stdio: "pipe",
    })
    await waitForOutput(server, "You can now view", "serve")
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await stopProcess(server)
    if (dir) removeSite(dir)
  })

  it("puts Helmet's tags into <head> in the static HTML", (ctx) => {
    if (!installed) return ctx.skip(notInstalled)
    const { head, body } = split(fs.readFileSync(path.join(dir, "public/index.html"), "utf8"))
    expect(head).toContain("<title>Helmet home</title>")
    expect(head).toContain('<meta name="description" content="Helmet home description"/>')
    expect(head).toContain('<link rel="canonical" href="https://example.com/"/>')
    expect(body).not.toMatch(/<title|name="description"|rel="canonical"/)
  })

  it("hydrates Helmet's tags and updates them on client navigation", async (ctx) => {
    if (!installed || !chromium) return ctx.skip(notInstalled ?? "Playwright is not installed")
    const { page, errors } = await newPage(browser, { warnings: true })
    await page.goto(`http://127.0.0.1:${HELMET}/`)
    await page.waitForFunction(() => (window as any).__initialClientRender === true)
    const state = () =>
      page.evaluate(() => {
        const list = (root: ParentNode) =>
          [...root.querySelectorAll('title, meta[name="description"], link[rel="canonical"]')].map(
            (e) => e.outerHTML,
          )
        return { title: document.title, head: list(document.head), body: list(document.body) }
      })
    expect(
      await page.evaluate(() => {
        const w = window as any
        return (
          w.__ssrNode === document.getElementById("ssr-marker") &&
          w.__ssrTitle === document.querySelector("title")
        )
      }),
    ).toBe(true)
    expect(await state()).toEqual({
      title: "Helmet home",
      head: [
        "<title>Helmet home</title>",
        '<meta name="description" content="Helmet home description">',
        '<link rel="canonical" href="https://example.com/">',
      ],
      body: [],
    })
    await page.click("#to-other")
    await expect.poll(async () => (await state()).title).toBe("Helmet other")
    expect(await state()).toEqual({
      title: "Helmet other",
      head: [
        "<title>Helmet other</title>",
        '<meta name="description" content="Helmet other description">',
      ],
      body: [],
    })
    await page.click("#to-other")
    await expect.poll(async () => (await state()).title).toBe("Helmet home")
    expect((await state()).head).toHaveLength(3)
    expect(errors).toEqual([])
    await page.close()
  })
})
