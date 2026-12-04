import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * gatsby-plugin-emotion from npm, unchanged, with @emotion/react and @emotion/styled: the css prop
 * without a JSX pragma (emotion's JSX runtime, which the plugin's Babel registration selects), the
 * `target` classes of styled components that component selectors need, <Global>, keyframes and a
 * ThemeProvider, server-rendered with emotion's inline <style> tags and hydrated without mismatches.
 * The fixture is test/fixtures/emotion.
 */

const site = path.resolve(import.meta.dirname, "fixtures/emotion")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const SERVE_PORT = 9541
const DEVELOP_PORT = 9542

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
/** the class attribute of the element with `id` */
const classOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z0-9]+ id="${id}"[^>]*class="([^"]+)"`))?.[1]

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

/** computed styles of the page that the browser shows, after hydration */
async function checkPage(page: any, url: string) {
  await page.goto(url)
  // hydrated: the button's click handler works
  await expect
    .poll(async () => {
      await page.click("#count")
      return page.textContent("#count")
    })
    .toMatch(/^Clicked [1-9]/)
  const style = (selector: string, prop: string) =>
    page.evaluate(
      ([s, p]: [string, string]) =>
        getComputedStyle(document.querySelector(s)!).getPropertyValue(p),
      [selector, prop],
    )
  expect(await style("#intro", "color")).toBe("rgb(0, 100, 0)")
  expect(await style("h1", "color")).toBe("rgb(102, 51, 153)")
  expect(await style("body", "margin-top")).toBe("0px")
  // the component selector `${Card} { margin-bottom: 24px }`
  expect(await style("article", "margin-bottom")).toBe("24px")
}

describe("e2e: gatsby-plugin-emotion", () => {
  describe("build", () => {
    beforeAll(() => {
      clean()
      execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
    })

    it("compiles the css prop with emotion's JSX runtime, in .js and .tsx files", () => {
      const html = read("index.html")
      expect(html).not.toContain('css="')
      const intro = classOf(html, "intro")!
      expect(intro).toMatch(/^css-[a-z0-9]+$/)
      expect(html).toContain(
        `<style data-emotion="css ${intro.slice(4)}">.${intro}{color:darkgreen;font-weight:700;}</style>`,
      )
      // a function of the theme
      expect(html).toContain("{color:#111111;}")
      const about = read("about/index.html")
      expect(about).not.toContain('css="')
      expect(about).toMatch(/\.css-[a-z0-9]+\{color:darkblue;\}/)
    })

    it("server-renders styled components, keyframes and <Global> styles inline", () => {
      const html = read("index.html")
      expect(html).toContain("body{margin:0;font-family:Georgia,serif;}")
      expect(html).toMatch(/\{color:rebeccapurple;[^}]*animation:animation-[a-z0-9]+ 1s ease-in;\}/)
      expect(html).toMatch(/@keyframes animation-[a-z0-9]+\{from\{opacity:0;\}to\{opacity:1;\}\}/)
      // no labels in production (autoLabel "dev-only")
      expect(html).not.toMatch(/class="css-[a-z0-9]+-(Title|Card|Wrapper)/)
    })

    it("gives styled components the target class that component selectors use", () => {
      const html = read("index.html")
      expect(html).not.toContain(".undefined")
      const article = html.match(/<article class="css-[a-z0-9]+ (e[a-z0-9]+)"/)?.[1]
      expect(article).toBeTruthy()
      expect(html).toMatch(new RegExp(`\\.css-[a-z0-9]+ \\.${article}\\{margin-bottom:24px;\\}`))
      // the same class in the browser bundle as in the HTML (no hydration mismatch)
      const assets = fs.readdirSync(path.join(site, "public/assets"))
      const target = new RegExp(`target:\\s*["'\`]${article}["'\`]`)
      expect(assets.some((f) => f.endsWith(".js") && target.test(read(`assets/${f}`)))).toBe(true)
    })

    it.skipIf(!chromium)("hydrates without mismatches", async () => {
      const server = spawn(process.execPath, [bin, "serve", "-p", String(SERVE_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      try {
        await waitForOutput(server, "You can now view", "serve")
        const browser = await chromium.launch()
        try {
          const { page, errors } = await newPage(browser)
          await checkPage(page, `http://localhost:${SERVE_PORT}/`)
          expect(errors).toEqual([])
        } finally {
          await browser.close()
        }
      } finally {
        await stopProcess(server)
      }
    })
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      clean()
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders the css prop and labels styled components with their names", async () => {
      const html = await (await fetch(`http://localhost:${DEVELOP_PORT}/`)).text()
      expect(html).not.toContain('css="')
      expect(classOf(html, "intro")).toMatch(/^css-[a-z0-9]+$/)
      expect(html).toMatch(/<h1 class="css-[a-z0-9]+-Title e[a-z0-9]+"/)
    })

    it("renders in the browser (component selectors throw there without targets)", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await checkPage(page, `http://localhost:${DEVELOP_PORT}/`)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
