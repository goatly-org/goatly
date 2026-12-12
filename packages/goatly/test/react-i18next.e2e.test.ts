import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * gatsby-plugin-react-i18next from npm, unchanged, with its translations read by
 * gatsby-source-filesystem (`localeJsonSourceName`): the Locale nodes of its onCreateNode, the
 * pages per language of its onCreatePage (also the `pages` option and the 404 pages), the page
 * query with `$language`, its wrapPageElement (i18next provider, namespaces per page), its Link
 * and useI18next, the html lang attribute and alternate links a site sets in Head, and in the
 * browser: hydration, navigation, the language switch and the redirect to the stored language.
 * The fixture is test/fixtures/react-i18next.
 */

const site = path.resolve(import.meta.dirname, "fixtures/react-i18next")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const SERVE_PORT = 9453
const DEVELOP_PORT = 9454

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const exists = (p: string) => fs.existsSync(path.join(site, "public", p))
const text = (html: string, id: string) => html.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`))?.[1]

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

describe("e2e: gatsby-plugin-react-i18next", () => {
  beforeAll(() => {
    clean()
    execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
  })

  it("builds every page per language, with the translations of its page query", () => {
    const en = read("index.html")
    const de = read("de/index.html")
    expect(text(en, "title")).toBe("Welcome")
    expect(text(de, "title")).toBe("Willkommen")
    // <Trans> with interpolation
    expect(text(en, "greeting")).toBe("Hello, Goatly!")
    expect(text(de, "greeting")).toBe("Hallo, Goatly!")
    expect(text(de, "language")).toBe("de")
    // the page's own namespace ("about") and the fallback namespace ("translation")
    const about = read("de/about/index.html")
    expect(text(about, "title")).toBe("Über uns")
    expect(text(about, "text")).toBe("Wir bauen statische Seiten.")
    expect(text(read("about/index.html"), "text")).toBe("We build static sites.")
  })

  it("follows the pages option and creates a 404 page per language", () => {
    expect(text(read("only-english/index.html"), "title")).toBe("Welcome")
    expect(exists("de/only-english/index.html")).toBe(false)
    expect(text(read("404.html"), "title")).toBe("Page not found")
    expect(text(read("de/404.html"), "title")).toBe("Seite nicht gefunden")
  })

  it("links within the language (its Link) and to the other languages", () => {
    const de = read("de/index.html")
    expect(de).toContain('<a id="about" hrefLang="de" href="/de/about/">Über uns</a>')
    expect(de).toContain('id="lang-en" hrefLang="en" href="/"')
    expect(read("index.html")).toContain('<a id="about" hrefLang="en" href="/about/">About us</a>')
    expect(read("about/index.html")).toContain('id="lang-de" hrefLang="de" href="/de/about/"')
  })

  it("renders the html lang attribute and the alternate links of Head", () => {
    expect(read("index.html")).toMatch(/^<!DOCTYPE html><html lang="en">/)
    const de = read("de/about/index.html")
    expect(de).toMatch(/^<!DOCTYPE html><html lang="de">/)
    expect(de).toContain(
      '<link rel="alternate" hrefLang="en" href="https://example.com/about/"/>' +
        '<link rel="alternate" hrefLang="de" href="https://example.com/de/about/"/>' +
        '<link rel="alternate" hrefLang="x-default" href="https://example.com/about/"/>',
    )
  })

  describe.skipIf(!chromium)("in the browser", () => {
    let server: ChildProcess | undefined
    const url = `http://127.0.0.1:${SERVE_PORT}`
    beforeAll(async () => {
      server = spawn(
        process.execPath,
        [bin, "serve", "-p", String(SERVE_PORT), "-H", "127.0.0.1"],
        { cwd: site, stdio: "pipe" },
      )
      await waitForOutput(server, "You can now view", "serve")
    })
    afterAll(() => stopProcess(server))

    it("hydrates, navigates within the language and switches it", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`${url}/de/`)
        await page.evaluate(() => ((window as any).__notReloaded = true))
        await page.click("#about")
        await page.waitForURL("**/de/about/")
        await expect.poll(() => page.textContent("#text")).toBe("Wir bauen statische Seiten.")
        expect(await page.getAttribute("html", "lang")).toBe("de")
        await page.click("#lang-en")
        await page.waitForURL(`${url}/about/`)
        await expect.poll(() => page.textContent("#text")).toBe("We build static sites.")
        expect(await page.getAttribute("html", "lang")).toBe("en")
        expect(await page.evaluate(() => (window as any).__notReloaded)).toBe(true)
        // the language picked with its Link is stored
        expect(await page.evaluate(() => localStorage.getItem("gatsby-i18next-language"))).toBe(
          "en",
        )
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })

    it("redirects a page without language prefix to the stored language", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`${url}/about/`)
        await page.evaluate(() => localStorage.setItem("gatsby-i18next-language", "de"))
        await page.goto(`${url}/`)
        await page.waitForURL(`${url}/de/`)
        await expect.poll(() => page.textContent("#title")).toBe("Willkommen")
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    const translation = path.join(site, "locales/de/translation.json")
    const original = fs.readFileSync(translation, "utf8")
    beforeAll(async () => {
      clean()
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(async () => {
      fs.writeFileSync(translation, original)
      await stopProcess(child)
    })

    it("updates a page when its translation file changes (a Locale node)", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`http://localhost:${DEVELOP_PORT}/de/`)
        await expect.poll(() => page.textContent("#title")).toBe("Willkommen")
        // the switcher imports the plugin's Link next to a require() (labels.json), and the page
        // imports it through a module that re-exports it (components/i18n.js)
        expect(await page.textContent("#lang-de")).toBe("Deutsch")
        // (the text above is already in the served HTML: wait for the client before the edit)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        fs.writeFileSync(translation, original.replace('"Willkommen"', '"Hallo Welt"'))
        await expect.poll(() => page.textContent("#title")).toBe("Hallo Welt")
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
