import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, removeSite, stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * `require()` in the site's code (webpack accepted it in ES modules, and Gatsby sites use it for
 * images: `<img src={require("./logo.png").default} />`) gives the same in develop as in a
 * production build: of an ES module, which an image is too, an object with its exports and
 * `__esModule`; of a CommonJS module and of JSON the value itself. Develop serves the modules
 * unbundled and rewrites the calls to imports, where the build has Rolldown's `require`.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = 9411

// a 1×1 PNG
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
)

const files: Record<string, string | Buffer> = {
  "package.json": JSON.stringify({ name: "require-site", private: true }),
  "gatsby-config.js": `module.exports = { trailingSlash: "always" }\n`,
  // CommonJS files that require ES modules
  "gatsby-ssr.js": `module.exports = require("./gatsby-shared")\n`,
  "gatsby-browser.js": `module.exports = require("./gatsby-shared")\n`,
  "gatsby-shared.js": `const React = require("react")
const Layout = require("./src/components/layout").default
const logo = require("./src/images/logo.png")
exports.wrapPageElement = ({ element }) =>
  React.createElement(Layout, { logo: typeof logo.default }, element)
`,
  "src/images/logo.png": png,
  "src/data.json": JSON.stringify({ a: 1, b: [2] }),
  "src/components/layout.js": `import * as React from "react"
export default function Layout({ logo, children }) {
  return <div data-layout={logo}>{children}</div>
}
`,
  "src/lib/named.ts": `export const helper = (): string => "helper"
export const version: number = 2
export default "named"
`,
  "src/lib/cjs-object.js": `exports.name = "cjs"\n`,
  "src/lib/cjs-function.js": `module.exports = function cjs() { return "called" }\n`,
  "src/pages/index.tsx": `import * as React from "react"
const shape = (v: any) =>
  \`\${typeof v} [\${Object.keys(v).sort().join(" ")}] __esModule:\${v.__esModule} default:\${typeof v.default}\`
const logo = require("../images/logo.png")
const rows = [
  \`image: \${shape(logo)}\`,
  \`image url: \${shape(require("../images/logo.png?url"))}\`,
  \`component: \${shape(require("../components/layout"))}\`,
  \`named: \${shape(require("../lib/named"))} \${require("../lib/named").helper()}\`,
  \`json: \${require("../data.json").a} \${require("../data.json").b[0]}\`,
  \`commonjs object: \${require("../lib/cjs-object").name}\`,
  \`commonjs function: \${typeof require("../lib/cjs-function")} \${require("../lib/cjs-function")()}\`,
]
export default function Index() {
  return (
    <main>
      <img alt="logo" src={logo.default} />
      <ul>{rows.map((row) => <li key={row} data-row>{row}</li>)}</ul>
    </main>
  )
}
`,
}

const expected = [
  "image: object [default] __esModule:true default:string",
  "image url: object [default] __esModule:true default:string",
  "component: object [default] __esModule:true default:function",
  "named: object [default helper version] __esModule:true default:string helper",
  "json: 1 2",
  "commonjs object: cjs",
  "commonjs function: function called",
]

const rowsOf = (html: string) =>
  [...html.matchAll(/<li data-row="true">(.*?)<\/li>/g)].map((m) => m[1]!)

describe("e2e: require() in develop and in the build", () => {
  let dir: string
  let child: ChildProcess | undefined
  const url = (pathname: string) => `http://localhost:${PORT}${pathname}`

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-require-site-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(dir)
  })

  it("the build gives an ES module's exports, an image's URL as `default`", () => {
    execFileSync(process.execPath, [bin, "build"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
    const html = fs.readFileSync(path.join(dir, "public/index.html"), "utf8")
    expect(rowsOf(html)).toEqual(expected)
    // the layout that the CommonJS gatsby-ssr requires
    expect(html).toContain('<div data-layout="string">')
  })

  it("develop gives the same, also to CommonJS files", async () => {
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
    })
    await waitForOutput(child, "/___graphql", "dev server")
    const res = await fetch(url("/"), { headers: { accept: "text/html" } })
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(rowsOf(html)).toEqual(expected)
    expect(html).toContain('<div data-layout="string">')
    // the image's URL is one the dev server serves
    const src = /<img alt="logo" src="([^"]*)"/.exec(html)![1]!
    const image = await fetch(url(src))
    expect([image.status, image.headers.get("content-type")]).toEqual([200, "image/png"])
  })

  it.skipIf(!chromium)("develop gives the same in the browser", async () => {
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.goto(url("/"))
      await page.waitForFunction(() => (window as any).___loader)
      await page.waitForSelector("[data-layout] li[data-row]")
      expect(
        await page.$$eval("li[data-row]", (rows: Element[]) => rows.map((r) => r.textContent)),
      ).toEqual(expected)
      expect(await page.getAttribute("[data-layout]", "data-layout")).toBe("string")
      expect(await page.$eval("img", (img: HTMLImageElement) => img.naturalWidth)).toBe(1)
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  })
})
