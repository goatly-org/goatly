import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { bin, createSite, removeSite } from "./e2e-helpers"
import { execFile } from "./exec"

/**
 * The location while a page renders on the server: its href is an absolute URL, so code written
 * for the browser can parse it (`new URL(location.href)`) and resolve relative URLs against it.
 */

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "ssr-location-site", private: true }),
  "gatsby-config.js": `module.exports = { trailingSlash: "always" }\n`,
  "src/pages/docs/a.jsx": `export default function A({ location }) {
  const url = new URL(location.href)
  return <main><p id="path">{url.pathname}</p><p id="relative">{new URL("../b/", location.href).pathname}</p></main>
}
`,
}

describe("e2e: the server-rendering location", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite("ssr-location", { files, modules: "goatly" })
  })
  afterAll(() => removeSite(dir))

  it("has an href that new URL() parses", () => {
    execFile(process.execPath, [bin, "build"], {
      cwd: dir,
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
    const html = fs.readFileSync(path.join(dir, "public/docs/a/index.html"), "utf8")
    expect(html).toContain('<p id="path">/docs/a/</p>')
    expect(html).toContain('<p id="relative">/docs/b/</p>')
  })
})
