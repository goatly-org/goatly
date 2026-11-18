import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { redactFixtureCopy } from "./e2e-helpers"

/**
 * Plugins keep per-page state in module scope between rendering a page and its `onRenderBody`:
 * react-helmet (react-side-effect records the mounted `<Helmet>`s while rendering, and
 * gatsby-plugin-react-helmet reads them with `Helmet.renderStatic()` in `onRenderBody`), or a
 * react-helmet-async context created in `wrapRootElement`. A build renders pages one at a time, so
 * each page gets its own state, as in Gatsby.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
const COUNT = 30

const files: Record<string, string> = {
  "gatsby-config.mjs": `export default {
  siteMetadata: { title: "Redact fixture", siteUrl: "https://example.com" },
  trailingSlash: "always",
  plugins: ["side-effect-title"],
}
`,
  "plugins/side-effect-title/package.json": JSON.stringify({
    name: "side-effect-title",
    version: "1.0.0",
  }),
  // like gatsby-plugin-react-helmet: reads what the page's render recorded
  "plugins/side-effect-title/gatsby-ssr.js": `import { recorded } from "../../src/side-effect"
import { jsx } from "react/jsx-runtime"
export const onRenderBody = ({ pathname, setHeadComponents }) => {
  setHeadComponents([jsx("meta", { name: "recorded-title", content: recorded.title + " @ " + pathname }, "r")])
  recorded.title = ""
}
`,
  // like react-side-effect on the server: records during render, in module scope
  "src/side-effect.ts": `export const recorded = { title: "" }
export function SideEffectTitle({ title }: { title: string }) {
  recorded.title = title
  return null
}
`,
}
for (let i = 1; i <= COUNT; i++)
  files[`src/pages/iso-${i}.tsx`] = `import { SideEffectTitle } from "../side-effect"
export default function Page() {
  return (
    <main>
      <SideEffectTitle title="iso ${i}" />
      <h1>iso ${i}</h1>
    </main>
  )
}
`

describe("e2e: build renders one page at a time", () => {
  let dir: string
  beforeAll(() => {
    dir = redactFixtureCopy(files)
    execFileSync(process.execPath, [bin, "build"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1" },
    })
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("onRenderBody sees the state its own page's render left in module scope", () => {
    for (let i = 1; i <= COUNT; i++) {
      const html = fs.readFileSync(path.join(dir, `public/iso-${i}/index.html`), "utf8")
      expect(html, `iso-${i}`).toContain(
        `<meta name="recorded-title" content="iso ${i} @ /iso-${i}/"/>`,
      )
    }
  })
})
