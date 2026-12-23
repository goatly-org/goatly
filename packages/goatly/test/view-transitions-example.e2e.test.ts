import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * examples/view-transitions: viewTransitions: true, shared view-transition-names, the
 * viewTransition option of <Link> and CSS for the transition types.
 */

const site = path.resolve(import.meta.dirname, "../../../examples/view-transitions")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = 9541
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

describe("e2e: the view transitions example", () => {
  let child: ChildProcess | undefined
  beforeAll(async () => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
    child = spawn(process.execPath, [bin, "serve", "-p", String(PORT)], {
      cwd: site,
      stdio: "pipe",
    })
    await waitForOutput(child, `localhost:${PORT}`, "serve")
  })
  afterAll(() => stopProcess(child))

  it("builds the herd and a page per goat, with the same view-transition-name", () => {
    expect(read("index.html")).toContain("view-transition-name:goat-heidi")
    for (const goat of ["heidi", "pepper", "clover", "biscuit"])
      expect(read(`goats/${goat}/index.html`)).toContain(`view-transition-name:goat-${goat}`)
  })

  it.skipIf(!chromium)("animates the navigations as the example describes", async () => {
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser, { warnings: true })
      // each view transition: its types, and the animations of its pseudo-elements
      await page.addInitScript(() => {
        const start = document.startViewTransition.bind(document)
        const w = window as any
        w.__transitions = []
        document.startViewTransition = ((options: any) => {
          const transition = start(options)
          const record: { types: string[]; animations: string[] } = { types: [], animations: [] }
          w.__transitions.push(record)
          void transition.ready.then(() => {
            record.types = Array.from(transition.types).sort()
            record.animations = document.documentElement
              .getAnimations({ subtree: true })
              .map((a: any) => `${a.effect.pseudoElement} ${a.animationName}`)
              .filter((a: string) => a.includes("slide"))
              .sort()
          })
          return transition
        }) as typeof document.startViewTransition
      })
      const transitions = () => page.evaluate(() => (window as any).__transitions)
      const heading = () => page.textContent("h1")
      await page.goto(`http://localhost:${PORT}/`)
      await page.waitForFunction(() => (window as any).___navigate)
      await page.evaluate(() => ((window as any).__notReloaded = true))

      /** the slides of a transition: the page, and the goats on one of the two pages only */
      const slide = (direction: "forward" | "back", from: string[], to: string[]) => {
        const [out, into] =
          direction === "forward" ? ["to-left", "from-right"] : ["to-right", "from-left"]
        const names = (goats: string[]) => [
          "root",
          ...goats.flatMap((g) => [`goat-${g}`, `goat-name-${g}`]),
        ]
        return {
          types: [direction],
          animations: [
            ...names(from).map((name) => `::view-transition-old(${name}) slide-${out}`),
            ...names(to).map((name) => `::view-transition-new(${name}) slide-${into}`),
          ].sort(),
        }
      }

      // the herd to a goat: the page slides, the goat's picture and name morph (they don't slide),
      // the other goats slide out with the page
      await page.click("#goat-heidi")
      await expect.poll(heading).toBe("Heidi")
      const toHeidi = slide("forward", ["pepper", "clover", "biscuit"], [])
      await expect.poll(transitions).toEqual([toHeidi])

      // goat to goat: both goats slide with the page
      await page.click("#next")
      await expect.poll(heading).toBe("Pepper")
      // the previous goat (types: ["back"]) and the back button slide the other way, forward
      // like a link: back always undoes forward's slide
      await page.click("#previous")
      await expect.poll(heading).toBe("Heidi")
      await page.goBack()
      await expect.poll(heading).toBe("Pepper")
      await page.goForward()
      await expect.poll(heading).toBe("Heidi")
      await expect
        .poll(transitions)
        .toEqual([
          toHeidi,
          slide("forward", ["heidi"], ["pepper"]),
          slide("back", ["pepper"], ["heidi"]),
          slide("back", ["heidi"], ["pepper"]),
          slide("forward", ["pepper"], ["heidi"]),
        ])

      // the About link (viewTransition={false}): no transition
      await page.click("#to-about")
      await expect.poll(heading).toBe("About")
      await page.waitForTimeout(100)
      expect(await transitions()).toHaveLength(5)

      expect(await page.evaluate(() => (window as any).__notReloaded)).toBe(true)
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  })

  it.skipIf(!chromium)(
    "scrolls instantly in a transition, fragments animate only with true, navigate(-1) keeps its option",
    async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        // each view transition: its types, and the scroll position when the new page is captured
        await page.addInitScript(() => {
          const start = document.startViewTransition.bind(document)
          const w = window as any
          w.__transitions = []
          document.startViewTransition = ((options: any) => {
            const transition = start(options)
            const record: { types?: string[]; scrollY?: number } = {}
            w.__transitions.push(record)
            void transition.updateCallbackDone.then(() => {
              record.types = Array.from(transition.types).sort()
              record.scrollY = Math.round(window.scrollY)
            })
            return transition
          }) as typeof document.startViewTransition
        })
        const transitions = () => page.evaluate(() => (window as any).__transitions)
        await page.goto(`http://localhost:${PORT}/`)
        await page.waitForFunction(() => (window as any).___navigate)
        // scroll-behavior: smooth would still be scrolling when the browser captures the new page
        await page.addStyleTag({
          content: "html { scroll-behavior: smooth } main { padding-bottom: 3000px }",
        })
        await page.evaluate(() => window.scrollTo({ top: 1200, behavior: "instant" }))
        await page.click("#goat-heidi")
        await expect.poll(transitions).toEqual([{ types: ["forward"], scrollY: 0 }])

        // a fragment of the same page: not with { types } (e.g. from a LinkProvider), with true
        const navigate = (to: string | number, viewTransition: unknown) =>
          page.evaluate(
            ([to, viewTransition]: [string | number, unknown]) =>
              (window as any).___navigate(to, { viewTransition }),
            [to, viewTransition],
          )
        await navigate("/goats/heidi/#a", { types: ["x"] })
        await expect.poll(() => page.evaluate(() => location.hash)).toBe("#a")
        await page.waitForTimeout(100)
        expect(await transitions()).toHaveLength(1)
        await navigate("/goats/heidi/#b", true)
        await expect.poll(transitions).toHaveLength(2)

        // navigate(-1) with an option: it is the back navigation's
        await page.click("#next")
        await expect.poll(transitions).toHaveLength(3)
        // (once Pepper is on screen: back to Heidi before that would stay on the page on screen,
        // which runs no transition)
        await expect.poll(() => page.textContent("h1")).toBe("Pepper")
        await navigate(-1, { types: ["close"] })
        await expect.poll(async () => (await transitions())[3]?.types).toEqual(["back", "close"])
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    },
  )
})
