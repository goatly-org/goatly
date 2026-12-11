import fs from "node:fs"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  newPage,
  preactFixtureCopy,
  removeSite,
  stopProcess,
  waitForOutput,
} from "./e2e-helpers"

/**
 * `goatly develop` of a copy of test/fixtures/preact: server rendering with Preact through Node's
 * module hooks (the site has no react), hydration, and Fast Refresh by Prefresh.
 */

const SITE_TITLE = "Preact fixture"
// (goatly-redact's tests use 8464 and 8465, test/preact.e2e.test.ts 8466)
const develop = 8467
const base = `http://localhost:${develop}`

const split = (html: string) => {
  const end = html.indexOf("</head>")
  return { head: html.slice(0, end), body: html.slice(end) }
}

describe("e2e: Preact in develop", () => {
  let site: string
  let child: ChildProcess

  beforeAll(async () => {
    site = preactFixtureCopy()
    child = spawn(process.execPath, [coreBin, "develop", "-p", String(develop)], {
      cwd: site,
      stdio: "pipe",
    })
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(site)
  })

  it("server-renders with Preact and puts the Head into <head>", async () => {
    const html = await (await fetch(`${base}/`)).text()
    const { head, body } = split(html)
    expect(head).toContain(`<title data-gatsby-head="true">Home | ${SITE_TITLE}</title>`)
    expect(body).not.toMatch(/<title[\s>]/)
    expect(head).toContain('<meta name="from-ssr" content="onRenderBody"/>')
    // the React version preact/compat reports: react resolved to Preact on the server
    const version = ((await import("preact/compat")) as unknown as { version: string }).version
    expect(body).toContain(`<p id="react-version-ssr">${version}</p>`)
    // Preact's Suspense markers: written by preact-render-to-string
    const suspense = await (await fetch(`${base}/suspense-data/`)).text()
    expect(suspense).toMatch(/<!--\$s-->[\s\S]*Hello from a suspense cache[\s\S]*<!--\/\$s-->/)
  })

  it.skipIf(!chromium)(
    "hydrates without warnings and keeps state on Fast Refresh",
    async () => {
      const counterFile = path.join(site, "src/components/counter.tsx")
      const original = fs.readFileSync(counterFile, "utf8")
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`${base}/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(
          await page.evaluate(() => {
            const w = window as any
            return (
              !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
            )
          }),
        ).toBe(true)
        expect(await page.title()).toBe(`Home | ${SITE_TITLE}`)
        await page.click("#counter")
        await page.click("#counter")
        await expect.poll(() => page.textContent("#counter")).toBe("Count: 2")
        await page.evaluate(() => {
          const w = window as any
          w.__noReload = true
          w.__counter = document.getElementById("counter")
        })

        // an edit of the component's markup: the state survives, the page is not reloaded
        fs.writeFileSync(counterFile, original.replace("Count: {count}", "Clicks: {count}"))
        await expect.poll(() => page.textContent("#counter"), { timeout: 15_000 }).toBe("Clicks: 2")
        expect(
          await page.evaluate(() => {
            const w = window as any
            return {
              noReload: w.__noReload,
              same: w.__counter === document.getElementById("counter"),
            }
          }),
        ).toEqual({ noReload: true, same: true })

        // a changed hook signature: the component is remounted with new state, still no reload
        fs.writeFileSync(
          counterFile,
          `import { useState } from "react"

export default function Counter() {
  const [count, setCount] = useState(10)
  const [step] = useState(1)
  return (
    <button id="counter" type="button" onClick={() => setCount(count + step)}>
      Reset: {count}
    </button>
  )
}
`,
        )
        await expect.poll(() => page.textContent("#counter"), { timeout: 15_000 }).toBe("Reset: 10")
        expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
        expect(errors).toEqual([])
      } finally {
        fs.writeFileSync(counterFile, original)
        await browser.close()
      }
    },
    60_000,
  )
})
