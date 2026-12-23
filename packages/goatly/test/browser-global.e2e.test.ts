import fs from "node:fs"
import path from "node:path"
import { execFileSync, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  bin,
  chromium,
  createSite,
  freePort,
  newPage,
  removeSite,
  startDevelop,
  stopProcess,
} from "./e2e-helpers"

/**
 * Node's `global` in the browser: webpack 5 (and so Gatsby) replaced it with the global object,
 * and older npm packages still read it. goatly defines it as `globalThis` for the client bundle,
 * in develop and in the build. Only free references change: a parameter or a key named `global`
 * stays as it is.
 */

const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "browser-global-site", private: true }),
  "gatsby-config.js": `module.exports = { trailingSlash: "always" }\n`,
  // an old CommonJS package that reads `global`
  "node_modules/old-lib/package.json": JSON.stringify({ name: "old-lib", main: "index.js" }),
  "node_modules/old-lib/index.js": `module.exports = function mark() {
  global.__oldLib = "set"
  return typeof global
}
`,
  "src/pages/index.jsx": `import * as React from "react"
import mark from "old-lib"
const own = (global) => global
export default function Index() {
  const kind = mark()
  const [seen, setSeen] = React.useState("server")
  React.useEffect(() => setSeen(window.__oldLib + " " + own("param") + " " + { global: "key" }.global), [])
  return <main><p id="row">{kind} {seen}</p></main>
}
`,
}

describe("e2e: `global` in the browser", () => {
  let dir: string
  let child: ChildProcess | undefined
  const url = `http://localhost:${PORT}/`

  beforeAll(() => {
    dir = createSite("browser-global-site", { files, modules: "goatly" })
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(dir)
  })

  it("the build replaces it in the client bundle only", () => {
    execFileSync(process.execPath, [bin, "build"], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
    const html = fs.readFileSync(path.join(dir, "public/index.html"), "utf8")
    expect(html.replace(/<!-- -->/g, "")).toContain('<p id="row">object server</p>')
    const js = fs
      .readdirSync(path.join(dir, "public"), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".js"))
      .map((file) => fs.readFileSync(path.join(dir, "public", file), "utf8"))
      .join("\n")
    expect(js).toContain("globalThis.__oldLib")
    expect(js).not.toMatch(/\bglobal\.__oldLib/)
  })

  it.skipIf(!chromium)("develop gives the package the global object", async () => {
    child = await startDevelop(dir, { port: PORT })
    const browser = await chromium.launch()
    try {
      const { page, errors } = await newPage(browser)
      await page.goto(url)
      await page.waitForFunction(
        () => document.querySelector("#row")?.textContent === "object set param key",
      )
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  })
})
