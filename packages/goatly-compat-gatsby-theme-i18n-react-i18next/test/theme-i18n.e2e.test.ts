import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, stopProcess, waitForOutput } from "../../goatly/test/e2e-helpers"

/**
 * gatsby-theme-i18n from npm, unchanged (its pages per locale, LocalizedLink, LocalesList,
 * useLocalization, and the html lang attribute, alternate links and og:locale tags of its
 * react-helmet SEO component), with this package in place of gatsby-theme-i18n-react-i18next: the
 * translation files of the `locales` option in the server-rendered HTML and in the browser, where
 * the original's webpack require context throws. The fixture is test/fixtures/theme-i18n.
 */

const site = path.resolve(import.meta.dirname, "fixtures/theme-i18n")
const bin = path.resolve(import.meta.dirname, "../../goatly/bin/goatly.js")
const SERVE_PORT = 9493
const DEVELOP_PORT = 9494

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const text = (html: string, id: string) => html.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`))?.[1]
const assets = () =>
  fs
    .readdirSync(path.join(site, "public/assets"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => read(`assets/${f}`))
    .join("\n")

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

describe("e2e: gatsby-theme-i18n with @goatly/compat-gatsby-theme-i18n-react-i18next", () => {
  beforeAll(() => {
    clean()
    execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
  })

  it("builds every page per locale, translated with the namespaces of i18nextOptions", () => {
    const en = read("index.html")
    const de = read("de/index.html")
    expect(text(en, "title")).toBe("Welcome")
    expect(text(de, "title")).toBe("Willkommen")
    expect(text(de, "greeting")).toBe("Hallo, Goatly!")
    expect(text(de, "locale")).toBe("de")
    expect(text(read("de/about/index.html"), "text")).toBe("Wir bauen statische Seiten.")
    expect(text(read("about/index.html"), "text")).toBe("We build static sites.")
    // a namespace in a subdirectory, and one only in the fallback language
    expect(text(read("de/about/index.html"), "imprint")).toBe("Impressum")
    expect(text(read("about/index.html"), "imprint")).toBe("Imprint")
    expect(text(read("de/about/index.html"), "footer")).toBe("Made with goatly")
    expect(de).toContain('<a id="about" href="/de/about/">Über uns</a>')
    expect(en).toContain('<a id="about" href="/about/">About us</a>')
  })

  it("renders the theme's html lang attribute, alternate links and og:locale tags", () => {
    expect(read("index.html")).toMatch(/^<!DOCTYPE html><html lang="en-US">/)
    const de = read("de/about/index.html")
    expect(de).toMatch(/^<!DOCTYPE html><html lang="de-DE">/)
    expect(de).toContain('rel="alternate" hrefLang="x-default" href="https://example.com"/>')
    expect(de).toContain('rel="alternate" hrefLang="de-DE" href="https://example.com/de/about/"/>')
    expect(de).toContain('rel="alternate" hrefLang="en-US" href="https://example.com/about/"/>')
    expect(de).toContain('property="og:locale" content="de_DE"/>')
  })

  it("bundles the translation files, without a require of the locales directory", () => {
    const js = assets()
    expect(js).toContain("Wir bauen statische Seiten.")
    expect(js).not.toMatch(/locales\/\$\{/)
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

    it("hydrates and navigates within the locale", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`${url}/de/`)
        await page.evaluate(() => ((window as any).__notReloaded = true))
        await page.click("#about")
        await page.waitForURL("**/de/about/")
        await expect.poll(() => page.textContent("#text")).toBe("Wir bauen statische Seiten.")
        expect(await page.getAttribute("html", "lang")).toBe("de-DE")
        await page.click("#home")
        await page.waitForURL(`${url}/de/`)
        await expect.poll(() => page.textContent("#greeting")).toBe("Hallo, Goatly!")
        expect(await page.evaluate(() => (window as any).__notReloaded)).toBe(true)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })

  describe.skipIf(!chromium)("develop", () => {
    let child: ChildProcess | undefined
    const file = path.join(site, "src/i18n/locales/de/about.json")
    const original = fs.readFileSync(file, "utf8")
    const added = path.join(site, "src/i18n/locales/de/news.json")
    beforeAll(async () => {
      clean()
      fs.rmSync(added, { force: true })
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(async () => {
      fs.writeFileSync(file, original)
      fs.rmSync(added, { force: true })
      await stopProcess(child)
    })

    it("serves the translations and updates them when a file changes", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`http://localhost:${DEVELOP_PORT}/de/about/`)
        await expect.poll(() => page.textContent("#text")).toBe("Wir bauen statische Seiten.")
        // (the text above is already in the served HTML: wait for the client before the edit)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        fs.writeFileSync(file, original.replace("Wir bauen", "Wir schreiben"))
        await expect.poll(() => page.textContent("#text")).toBe("Wir schreiben statische Seiten.")
        // a new file (of a namespace in i18nextOptions.ns) reloads the page with it
        expect(await page.textContent("#news")).toBe("no news")
        fs.writeFileSync(added, JSON.stringify({ title: "Neuigkeiten" }))
        await expect.poll(() => page.textContent("#news")).toBe("Neuigkeiten")
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
