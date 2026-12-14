import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, removeSite, stopProcess, waitForOutput, freePort } from "./e2e-helpers"

/**
 * `require()` in the site's code (webpack accepted it in ES modules, and Gatsby sites use it for
 * images: `<img src={require("./logo.png").default} />`) gives the same in develop as in a
 * production build: of an ES module, which an image is too, an object with its exports and
 * `__esModule`; of a CommonJS module and of JSON the value itself. Develop serves the modules
 * unbundled and rewrites the calls to imports, where the build has Rolldown's `require`.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()

// a 1×1 PNG
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
)

/** a module in both forms: `require()` of it gives another value */
const changing = {
  esModule: `export default function changing() { return "ES module" }\n`,
  commonJs: `module.exports = function changing() { return "CommonJS" }\n`,
}

const files: Record<string, string | Buffer> = {
  "package.json": JSON.stringify({ name: "require-site", private: true }),
  // (with a module that a Vite plugin provides: an ES module too)
  "gatsby-config.js": `module.exports = {
  trailingSlash: "always",
  vite: {
    plugins: [
      {
        name: "virtual-thing",
        resolveId: (id) => (id === "virtual:thing" ? "\\0virtual:thing" : null),
        load: (id) => (id === "\\0virtual:thing" ? "export default { v: 1 }" : null),
        // A hook that asks to run before those of other plugins and that waits, as plugins do
        // that look at the changed file. It says when it starts for the browser (Vite then has
        // not called any hook for server rendering yet) and when it runs for server rendering.
        hotUpdate: {
          order: "pre",
          async handler({ file }) {
            if (!file.endsWith("/changing.js")) return
            if (this.environment.name !== "client") return console.log("hot update: done")
            console.log("hot update: started")
            await new Promise((resolve) => setTimeout(resolve, 300))
          },
        },
      },
    ],
  },
}
`,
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
  // (rewritten as a CommonJS module while develop runs)
  "src/lib/changing.js": changing.esModule,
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
  \`virtual: \${shape(require("virtual:thing"))} \${require("virtual:thing").default.v}\`,
  \`changing: \${typeof require("../lib/changing")} \${(require("../lib/changing").default ?? require("../lib/changing"))()}\`,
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
  "virtual: object [default] __esModule:true default:object 1",
  "changing: object ES module",
]
/** the rows once src/lib/changing.js is a CommonJS module */
const expectedCommonJs = [...expected.slice(0, -1), "changing: function CommonJS"]

const rowsOf = (html: string) =>
  [...html.matchAll(/<li data-row="true">(.*?)<\/li>/g)].map((m) => m[1]!)

describe("e2e: require() in develop and in the build", () => {
  let dir: string
  let child: ChildProcess | undefined
  /** what develop has printed */
  let output = ""
  /** the changes of the changing file that the dev server has heard of (see the site's plugin) */
  const hotUpdates = () => output.split("hot update: started").length - 1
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
    child.stdout!.on("data", (d) => (output += String(d)))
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

  const rowsInBrowser = async () => {
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.goto(url("/"))
      await page.waitForFunction(() => (window as any).___loader)
      await page.waitForSelector("[data-layout] li[data-row]")
      const rows = await page.$$eval("li[data-row]", (rows: Element[]) =>
        rows.map((r) => r.textContent),
      )
      const layout = await page.getAttribute("[data-layout]", "data-layout")
      const width = await page.$eval("img", (img: HTMLImageElement) => img.naturalWidth)
      return { rows, layout, width, errors }
    } finally {
      await browser.close()
    }
  }

  it.skipIf(!chromium)("develop gives the same in the browser", async () => {
    expect(await rowsInBrowser()).toEqual({
      rows: expected,
      layout: "string",
      width: 1,
      errors: [],
    })
  })

  const rows = async () =>
    rowsOf(await (await fetch(url("/"), { headers: { accept: "text/html" } })).text())

  it("follows a required file that becomes a CommonJS module, and an ES module again", async () => {
    // (the page that requires it is not touched: the dev server made its code for the other form)
    for (const [content, want] of [
      [changing.commonJs, expectedCommonJs],
      [changing.esModule, expected],
    ] as const) {
      const started = waitForOutput(child!, "hot update: started", "the hot update")
      const done = waitForOutput(child!, "hot update: done", "the hot update")
      fs.writeFileSync(path.join(dir, "src/lib/changing.js"), content)
      // As soon as the dev server has the change, and while other plugins' hooks still wait: the
      // call is the one for the file's new form (not the old call with the new content)
      await started
      expect(await rows()).toEqual(want)
      // (the browser's page is not reloaded under the test)
      await done
      if (chromium)
        expect(await rowsInBrowser()).toEqual({
          rows: want,
          layout: "string",
          width: 1,
          errors: [],
        })
    }
  })

  /** (a save of its own: the watcher reports one change of a file per 50 ms) */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 300))

  it("follows a required file that a save empties before it writes it", async () => {
    const file = path.join(dir, "src/lib/changing.js")
    for (const [content, want] of [
      [changing.commonJs, expectedCommonJs],
      [changing.esModule, expected],
    ] as const) {
      await pause()
      fs.writeFileSync(file, "")
      // Requests in between, until one has the empty file: the call is rewritten for it, as for
      // an ES module (and the page fails: the module exports nothing)
      const end = Date.now() + 1000
      let between = await rows()
      while (between.length && Date.now() < end) between = await rows()
      fs.writeFileSync(file, content)
      await expect.poll(rows).toEqual(want)
    }
  })

  it("follows two saves of which the watcher reports the first", async () => {
    const file = path.join(dir, "src/lib/changing.js")
    // the first save keeps the file's form, the second one changes it: the dev server doesn't go
    // by what the file contains when it hears of the change
    await pause()
    let started = waitForOutput(child!, "hot update: started", "the hot update")
    fs.writeFileSync(file, `${changing.esModule}// edited\n`)
    await started
    fs.writeFileSync(file, changing.commonJs)
    expect(await rows()).toEqual(expectedCommonJs)
    // the first save changes the form and the page is requested, then the second save changes it
    // back: the dev server finds that when it reads the file again. (Both saves get the same
    // time, as on a file system that keeps whole seconds: the file's time doesn't tell either.
    // And when the two took longer than the watcher's 50 ms, on a slow machine, it reported the
    // second one too: again then.)
    const time = new Date(Math.floor(Date.now() / 1000) * 1000)
    const save = (content: string) => {
      fs.writeFileSync(file, content)
      fs.utimesSync(file, time, time)
    }
    for (let attempt = 0, reported = 2; attempt < 3 && reported > 1; attempt++) {
      await pause()
      const before = hotUpdates()
      started = waitForOutput(child!, "hot update: started", "the hot update")
      save(`${changing.esModule}// edited\n`)
      await started
      expect(await rows()).toEqual(expected)
      save(changing.commonJs)
      await expect.poll(rows).toEqual(expectedCommonJs)
      await pause()
      reported = hotUpdates() - before
    }
    // (as the site was)
    await pause()
    fs.writeFileSync(file, changing.esModule)
    await expect.poll(rows).toEqual(expected)
  })
})
