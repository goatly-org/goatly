import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * develop shows the errors that Vite's overlay does not know of in it: uncaught errors in the
 * browser, a page that failed to render on the server, and errors in the site's queries – each
 * with its place in the source file and a code frame. Without it, a component that throws or a
 * broken query leaves a blank page, and the error is only in the console or the terminal.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = 9531

const queryPage = (field: string) => `import { graphql } from "gatsby"
export default function Query({ data }: any) {
  return <h1>{data.site.siteMetadata.title}</h1>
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
}

describe("e2e: develop's error overlay", () => {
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
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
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
  afterAll(async () => {
    await browser?.close()
    await stopProcess(child)
    removeSite(dir)
  })

  it.skipIf(!chromium)("shows a page that failed to render on the server", async () => {
    const page = await browser.newPage()
    await page.goto(url("/render/"))
    const overlay = await overlayOf(page)
    expect(overlay.plugin).toBe("[plugin:goatly:ssr]")
    expect(overlay.message).toContain(
      'Server-side rendering of "/render/" failed: thrown while rendering',
    )
    // the place in the source file (not mapped twice: Node maps the module runner's stacks)
    expect(overlay.file).toBe(`${file("src/pages/render.tsx")}:2:9`)
    expect(overlay.frame).toMatch(/^2 +\|   throw new Error\("thrown while rendering"\)/m)
    expect(overlay.stack).toMatch(/frames? in node_modules/)
    await page.close()
  })

  it.skipIf(!chromium)("shows an error thrown while rendering in the browser", async () => {
    const page = await browser.newPage()
    await page.goto(url("/browser/"))
    const overlay = await overlayOf(page)
    expect(overlay.plugin).toBe("[plugin:goatly:browser]")
    expect(overlay.message).toBe("Uncaught Error: thrown in the browser")
    // mapped from the module the browser ran to the source file
    expect(overlay.file).toBe(`${file("src/pages/browser.tsx")}:2:44`)
    expect(overlay.frame).toMatch(/^2 +\|   if \(typeof window/m)
    expect(overlay.stack).toContain(`at Browser (${file("src/pages/browser.tsx")}:2:44)`)
    await page.close()
  })

  it.skipIf(!chromium)("shows an error thrown in an event handler", async () => {
    const page = await browser.newPage()
    await page.goto(url("/click/"))
    await page.click("button")
    const overlay = await overlayOf(page)
    expect(overlay.message).toBe("Uncaught Error: thrown on click")
    expect(overlay.file).toBe(`${file("src/pages/click.tsx")}:5:15`)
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
    expect(overlay.plugin).toBe("[plugin:goatly:graphql]")
    expect(overlay.message).toBe('Cannot query field "nosuch" on type "SiteSiteMetadata".')
    expect(overlay.file).toBe(`${file("src/pages/query.tsx")}:9:9`)
    expect(overlay.frame).toMatch(/^9 +\| {9}nosuch\n +\| {9}\^$/m)
    // the page keeps the data of its last good query, as in Gatsby
    expect((await shown(page)).page).toBe("Overlay")

    // and every page opened while it is there (`gatsby build` fails on it): also the query's own,
    // rendered with its last good query
    const other = await browser.newPage()
    await other.goto(url("/"))
    expect((await overlayOf(other)).file).toBe(`${file("src/pages/query.tsx")}:9:9`)
    expect((await shown(other)).page).toBe("index")
    const reopened = await browser.newPage()
    await reopened.goto(url("/query/"))
    expect((await overlayOf(reopened)).file).toBe(`${file("src/pages/query.tsx")}:9:9`)
    expect((await shown(reopened)).page).toBe("Overlay")

    // fixed: the overlays close, and the page uses the new query
    fs.writeFileSync(file("src/pages/query.tsx"), queryPage("title"))
    for (const p of [page, other, reopened])
      await p.waitForFunction(() => !document.querySelector("vite-error-overlay"))
    expect((await shown(page)).page).toBe("Overlay")
    for (const p of [page, other, reopened]) await p.close()
  })
})
