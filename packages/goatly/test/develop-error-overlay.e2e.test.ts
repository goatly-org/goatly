import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { chromium, freePort, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * develop shows the errors that Vite's overlay does not know of in it: uncaught errors in the
 * browser, a page that failed to render on the server, and errors in the site's queries – each
 * with its place in the source file and a code frame. Without it, a component that throws or a
 * broken query leaves a blank page, and the error is only in the console or the terminal.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")

const queryPage = (field: string, mark = "") => `import { graphql } from "gatsby"
export default function Query({ data }: any) {
  return <h1 data-mark="${mark}">{data.site.siteMetadata.title}</h1>
}
export const query = graphql\`
  query QueryPage {
    site {
      siteMetadata {
        ${field}
      }
    }
  }
\`
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "dev-error-overlay-site", private: true, type: "module" }),
  "gatsby-config.js": `export default { siteMetadata: { title: "Overlay" } }\n`,
  // a page has started in the browser, not only shown the server's markup
  "gatsby-browser.js": `export const onInitialClientRender = () => {
  window.__initialClientRender = true
}
`,
  "src/pages/index.tsx": "export default function Index() { return <h1>index</h1> }\n",
  "src/pages/render.tsx": `export default function Render() {
  throw new Error("thrown while rendering")
}
`,
  "src/pages/browser.tsx": `export default function Browser() {
  if (typeof window !== "undefined") throw new Error("thrown in the browser")
  return <h1>server</h1>
}
`,
  "src/pages/click.tsx": `export default function Click() {
  return (
    <button
      onClick={() => {
        throw new Error("thrown on click")
      }}
    >
      click
    </button>
  )
}
`,
  "src/pages/query.tsx": queryPage("title"),
  // a client-only route (its URLs are not the page's path), which only the server cannot render
  "src/pages/app/[...].tsx": `export default function App() {
  if (typeof window === "undefined") throw new Error("thrown on the server")
  return (
    <button
      onClick={() => {
        throw new Error("thrown later")
      }}
    >
      app
    </button>
  )
}
`,
  "src/pages/boundary.tsx": `import * as React from "react"
class Boundary extends React.Component<any, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? <h1>fallback</h1> : this.props.children
  }
}
function Widget(): React.ReactNode {
  if (typeof window !== "undefined") throw new Error("handled by the boundary")
  return null
}
export default function Page() {
  return (
    <Boundary>
      <Widget />
    </Boundary>
  )
}
`,
}

/** The tests, with the React of a fixture's node_modules. */
function overlayTests(react: string, fixture: string, PORT: number) {
  describe(`e2e: develop's error overlay (${react})`, () => {
    let dir: string
    let child: ChildProcess | undefined
    let browser: any
    const url = (pathname: string) => `http://localhost:${PORT}${pathname}`
    const file = (name: string) => path.join(dir, name)

    /** what the overlay shows (null: none), and the text of the page */
    async function shown(page: any) {
      return page.evaluate(() => {
        const overlay = document.querySelector("vite-error-overlay")
        const text = (selector: string) =>
          overlay?.shadowRoot?.querySelector(selector)?.textContent?.trim() ?? ""
        return {
          overlay: overlay
            ? {
                plugin: text(".plugin"),
                tip: text(".tip"),
                message: text(".message-body"),
                file: text(".file"),
                frame: text(".frame"),
                stack: text(".stack"),
              }
            : null,
          page: document.getElementById("___gatsby")?.textContent ?? "",
        }
      })
    }
    const overlayOf = async (page: any) => {
      await page.waitForSelector("vite-error-overlay", { state: "attached" })
      return (await shown(page)).overlay!
    }

    beforeAll(async () => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-dev-overlay-")))
      fs.symlinkSync(
        fs.realpathSync(path.join(import.meta.dirname, fixture, "node_modules")),
        path.join(dir, "node_modules"),
        "dir",
      )
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true })
        fs.writeFileSync(file(name), content)
      }
      child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
        cwd: dir,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
      if (chromium) browser = await chromium.launch()
    })
    // (a test that failed with a broken query must not fail the ones after it)
    afterEach(() => {
      const query = file("src/pages/query.tsx")
      if (fs.readFileSync(query, "utf8") !== queryPage("title"))
        fs.writeFileSync(query, queryPage("title"))
    })
    afterAll(async () => {
      await browser?.close()
      await stopProcess(child)
      removeSite(dir)
    })

    it.skipIf(!chromium)("shows a page that failed to render on the server", async () => {
      const page = await browser.newPage()
      await page.goto(url("/render/"))
      const overlay = await overlayOf(page)
      // (in plain words: no plugin's name, and Vite's hint about its config file is replaced)
      expect(overlay.plugin).toBe("")
      expect(overlay.tip).toBe(
        "Click a file's path to open it in your editor. Click outside, press Esc, or fix the code to dismiss.",
      )
      expect(overlay.message).toContain(
        'Server rendering of "/render/" failed in Render (src/pages/render.tsx:2)\n\nError: thrown while rendering',
      )
      // the place in the source file (not mapped twice: Node maps the module runner's stacks)
      expect(overlay.file).toBe("src/pages/render.tsx:2:9")
      expect(overlay.frame).toMatch(/^2 +\|   throw new Error\("thrown while rendering"\)/m)
      expect(overlay.stack).toMatch(/frames? in node_modules/)
      await page.close()
    })

    it.skipIf(!chromium)("shows an error thrown while rendering in the browser", async () => {
      const page = await browser.newPage()
      await page.goto(url("/browser/"))
      const overlay = await overlayOf(page)
      expect(overlay.message).toBe(
        "Unhandled runtime error in Browser (src/pages/browser.tsx:2)\n\nError: thrown in the browser",
      )
      // mapped from the module the browser ran to the source file
      expect(overlay.file).toBe("src/pages/browser.tsx:2:44")
      expect(overlay.frame).toMatch(/^2 +\|   if \(typeof window/m)
      expect(overlay.stack).toContain("at Browser (src/pages/browser.tsx:2:44)")
      await page.close()
    })

    it.skipIf(!chromium)("shows an error thrown in an event handler", async () => {
      const page = await browser.newPage()
      await page.goto(url("/click/"))
      await page.click("button")
      const overlay = await overlayOf(page)
      expect(overlay.message).toBe(
        "Unhandled runtime error in onClick (src/pages/click.tsx:5)\n\nError: thrown on click",
      )
      expect(overlay.file).toBe("src/pages/click.tsx:5:15")
      // the page itself still works
      expect((await shown(page)).page).toBe("click")
      await page.close()
    })

    it.skipIf(!chromium)("shows the site's query errors until they are fixed", async () => {
      const page = await browser.newPage()
      await page.goto(url("/query/"))
      await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Overlay")
      expect((await shown(page)).overlay).toBeNull()

      // an open page shows the error once the query is extracted again
      fs.writeFileSync(file("src/pages/query.tsx"), queryPage("nosuch"))
      let overlay = await overlayOf(page)
      expect(overlay.message).toContain(
        'Query error in src/pages/query.tsx:9\n\nCannot query field "nosuch" on type "SiteSiteMetadata".',
      )
      expect(overlay.message).toContain("GraphiQL (/___graphql)")
      expect(overlay.file).toBe("src/pages/query.tsx:9:9")
      expect(overlay.frame).toMatch(/^9 +\| {9}nosuch\n +\| {9}\^$/m)
      // the page keeps the data of its last good query, as in Gatsby
      expect((await shown(page)).page).toBe("Overlay")

      // and every page opened while it is there (`gatsby build` fails on it): also the query's own,
      // rendered with its last good query
      const other = await browser.newPage()
      await other.goto(url("/"))
      expect((await overlayOf(other)).file).toBe("src/pages/query.tsx:9:9")
      expect((await shown(other)).page).toBe("index")
      const reopened = await browser.newPage()
      await reopened.goto(url("/query/"))
      expect((await overlayOf(reopened)).file).toBe("src/pages/query.tsx:9:9")
      expect((await shown(reopened)).page).toBe("Overlay")

      // fixed: the overlays close, and the page uses the new query
      fs.writeFileSync(file("src/pages/query.tsx"), queryPage("title"))
      for (const p of [page, other, reopened])
        await p.waitForFunction(() => !document.querySelector("vite-error-overlay"))
      expect((await shown(page)).page).toBe("Overlay")
      for (const p of [page, other, reopened]) await p.close()
    })

    it.skipIf(!chromium)("shows an error that is still there after each update", async () => {
      const page = await browser.newPage()
      await page.goto(url("/query/"))
      await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Overlay")
      // and started: Vite's client drops an update of a module that has not run yet, and the page
      // would keep the one it loaded before the change
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      // (Vite's client closes the overlay when it updates the module, or loads the page again)
      for (const mark of ["1", "2", "3"]) {
        fs.writeFileSync(file("src/pages/query.tsx"), queryPage("nosuch", mark))
        await page.waitForFunction(
          (m: string) =>
            document.querySelector("h1")?.getAttribute("data-mark") === m &&
            !!document.querySelector("vite-error-overlay"),
          mark,
        )
        expect((await overlayOf(page)).file).toBe("src/pages/query.tsx:9:9")
      }
      fs.writeFileSync(file("src/pages/query.tsx"), queryPage("title"))
      await page.waitForFunction(() => !document.querySelector("vite-error-overlay"))
      await page.close()
    })

    it.skipIf(!chromium)(
      "shows the errors of a page at each of its URLs, and the page's later errors",
      async () => {
        const page = await browser.newPage()
        await page.goto(url("/app/some/route"))
        let overlay = await overlayOf(page)
        expect(overlay.message).toContain(
          'Server rendering of "/app/[...]/" failed in App (src/pages/app/[...].tsx:2)\n\nError: thrown on the server',
        )
        // closed: an error of the page itself is shown, not dropped for the server's
        await page.keyboard.press("Escape")
        await page.waitForFunction(() => !document.querySelector("vite-error-overlay"))
        await page.waitForTimeout(2100)
        await page.click("button")
        overlay = await overlayOf(page)
        expect(overlay.message).toContain("Error: thrown later")
        await page.keyboard.press("Escape")

        // fixed with an update in the browser (no new document): the server's error is gone
        fs.writeFileSync(
          file("src/pages/app/[...].tsx"),
          "export default function App() {\n  return <h1>fixed</h1>\n}\n",
        )
        await page.waitForFunction(() => document.querySelector("h1")?.textContent === "fixed")
        await page.evaluate(() => (window as any).___navigate("/"))
        await page.waitForFunction(() => document.querySelector("h1")?.textContent === "index")
        await page.evaluate(() => (window as any).___navigate("/app/other"))
        await page.waitForFunction(() => document.querySelector("h1")?.textContent === "fixed")
        await page.waitForTimeout(500)
        expect((await shown(page)).overlay).toBeNull()
        await page.close()
      },
    )

    it.skipIf(!chromium)("lists the errors that follow the one it shows", async () => {
      // the page's own errors, while the overlay of the first is open
      const page = await browser.newPage()
      await page.goto(url("/click/"))
      await page.waitForSelector("button")
      await page.evaluate(() => {
        for (const message of ["first", "second", "second", "third"])
          setTimeout(() => {
            throw new TypeError(message)
          })
      })
      await page.waitForFunction(() =>
        document
          .querySelector("vite-error-overlay")
          ?.shadowRoot?.querySelector(".stack")
          ?.textContent?.includes("TypeError: third"),
      )
      let overlay = await overlayOf(page)
      expect(overlay.message).toContain("TypeError: first")
      expect(overlay.stack).toContain("2 more errors after this one:")
      expect(overlay.stack.match(/TypeError: second/g)).toHaveLength(1)
      await page.close()

      // the site's query errors: each with its place, which Vite's overlay links to the editor
      const other = await browser.newPage()
      await other.goto(url("/"))
      await other.waitForFunction(() => document.querySelector("h1")?.textContent === "index")
      fs.writeFileSync(file("src/pages/query.tsx"), queryPage("nosuch\n        other"))
      overlay = await overlayOf(other)
      expect(overlay.message).toContain('Cannot query field "nosuch"')
      expect(overlay.stack).toBe(
        `1 more error in the site's queries:\n\nCannot query field "other" on type "SiteSiteMetadata".\n    at src/pages/query.tsx:10:9`,
      )
      fs.writeFileSync(file("src/pages/query.tsx"), queryPage("title"))
      await other.waitForFunction(() => !document.querySelector("vite-error-overlay"))
      await other.close()
    })

    it.skipIf(!chromium)("does not show an error that an error boundary handles", async () => {
      const page = await browser.newPage()
      await page.goto(url("/boundary/"))
      await page.waitForFunction(() => document.querySelector("h1")?.textContent === "fallback")
      await page.waitForTimeout(500)
      expect((await shown(page)).overlay).toBeNull()
      await page.close()
    })

    it.skipIf(!chromium)(
      "finds the first frame of a stack without a message line, and reads no file a stack names",
      async () => {
        const page = await browser.newPage()
        await page.goto(url("/click/"))
        await page.waitForSelector("button")
        const report = (stack: string) =>
          page.evaluate((stack: string) => {
            const error = Object.assign(new Error("reported"), { stack })
            window.dispatchEvent(new ErrorEvent("error", { error }))
          }, stack)
        // Firefox's and Safari's form: the first line is the frame that threw
        const moduleUrl: string = await page.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .map((e) => e.name)
            .find((name) => name.includes("src/pages/click.tsx"))!,
        )
        await report(`onClick@${moduleUrl}:5:1\ncallCallback@${url("/node_modules/x.js")}:1:1\n`)
        let overlay = await overlayOf(page)
        expect(overlay.message).toContain("Error: reported")
        expect(overlay.file).toMatch(/^src\/pages\/click\.tsx:\d+:\d+$/)
        expect(overlay.frame).not.toBe("")
        await page.keyboard.press("Escape")
        await page.waitForFunction(() => !document.querySelector("vite-error-overlay"))
        await page.waitForTimeout(2100)

        // a path in the browser's text is not a file to read
        const secret = file("gatsby-config.js")
        await report(`Error: reported\n    at f (${secret}:1:1)\n`)
        overlay = await overlayOf(page)
        expect(overlay.message).toContain("Error: reported")
        expect(overlay.file).toBe("")
        expect(overlay.frame).toBe("")
        await page.close()
      },
    )
  })
}

overlayTests("React 19", "fixtures/kitchen-sink", await freePort())
overlayTests("React 18", "fixtures/react18", await freePort())
