import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

/**
 * Vite's `build.cssCodeSplit: false` puts all of the site's CSS into one stylesheet (what Gatsby
 * builds: pages can then rely on rules of other pages' CSS files). No chunk lists that stylesheet
 * as its CSS, so pages have to link it by its own entry in Vite's manifest.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "css-bundle-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default {
  trailingSlash: "always",
  inlineCss: process.env.INLINE_CSS === "1",
  vite: { build: { cssCodeSplit: false } },
}
`,
  "gatsby-browser.js": `import "./src/global.css"\n`,
  "src/global.css": "body { margin: 0 }\n",
  "src/shared.css": ".shared { color: green }\n",
  "src/pages/index.css": ".index { color: red }\n",
  "src/pages/about.css": ".about { color: blue }\n",
  "src/pages/index.tsx": `import "./index.css"
import "../shared.css"
export default function Index() { return <h1 className="index shared">index</h1> }
`,
  "src/pages/about.tsx": `import "./about.css"
import "../shared.css"
export default function About() { return <h1 className="about shared">about</h1> }
`,
  "src/pages/plain.tsx": "export default function Plain() { return <h1>plain</h1> }\n",
  "src/pages/404.tsx": "export default function NotFound() { return <h1>not found</h1> }\n",
}

describe("e2e: build without CSS code splitting (Vite's build.cssCodeSplit: false)", () => {
  let dir: string
  const read = (file: string) => fs.readFileSync(path.join(dir, "public", file), "utf8")
  const stylesheets = (file: string) =>
    [...read(file).matchAll(/<link rel="stylesheet" href="([^"]*)"/g)].map((m) => m[1]!)
  const build = (env: Record<string, string> = {}) =>
    execFileSync(process.execPath, [bin, "build"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1", ...env },
    })
  const pages = ["index.html", "about/index.html", "plain/index.html", "404.html"]

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-css-bundle-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    build()
  })
  afterAll(() => removeSite(dir))

  it("links the one stylesheet on every page", () => {
    const css = fs.readdirSync(path.join(dir, "public/assets")).filter((f) => f.endsWith(".css"))
    expect(css).toHaveLength(1)
    // also a page without CSS of its own: it may use the rules of the others
    for (const page of pages)
      expect([page, stylesheets(page)]).toEqual([page, [`/assets/${css[0]}`]])
    const sheet = read(`assets/${css[0]}`)
    for (const rule of ["margin:0", ".shared{", ".index{", ".about{"]) expect(sheet).toContain(rule)
  })

  it("inlines it with inlineCss", () => {
    build({ INLINE_CSS: "1" })
    for (const page of pages) {
      expect(stylesheets(page)).toEqual([])
      const html = read(page)
      expect(html).toContain('data-identity="gatsby-global-css"')
      for (const rule of [".index{", ".about{"])
        expect([page, html.includes(rule)]).toEqual([page, true])
    }
  })
})
