import fs from "node:fs"
import path from "node:path"
import type { ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { execFile } from "./exec"
import { bin, createSite, freePort, removeSite, startDevelop, stopProcess } from "./e2e-helpers"

/**
 * Imports by the `baseUrl` (`components/hello`) and the `paths` (`@ui/greeting`) of the site's
 * tsconfig.json resolve in develop as in the build. The build's Rolldown resolved them by itself;
 * develop failed with "Failed to resolve import".
 */

const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "tsconfig-paths-site", private: true }),
  "gatsby-config.js": "module.exports = {}\n",
  // (allowJs: TypeScript, and so Vite, applies the paths to .js and .jsx files only with it)
  "tsconfig.json": JSON.stringify({
    compilerOptions: { allowJs: true, baseUrl: "src", paths: { "@ui/*": ["components/*"] } },
  }),
  "src/components/hello.jsx": `export default function Hello() {
  return <p id="hello">hello</p>
}
`,
  "src/components/greeting.ts": `export const greeting: string = "greeting"\n`,
  "src/pages/index.jsx": `import Hello from "components/hello"
import { greeting } from "@ui/greeting"
export default function Index() {
  return <main><Hello /><p id="greeting">{greeting}</p></main>
}
`,
}

const rendered = ['<p id="hello">hello</p>', '<p id="greeting">greeting</p>']

describe("e2e: imports by tsconfig.json baseUrl and paths", () => {
  describe("build", () => {
    let dir: string
    beforeAll(() => {
      dir = createSite("tsconfig-paths-build", { files, modules: "goatly" })
      execFile(process.execPath, [bin, "build"], {
        cwd: dir,
        env: { ...process.env, GOATLY_SILENT: "1" },
      })
    })
    afterAll(() => removeSite(dir))

    it("resolves them", () => {
      const html = fs.readFileSync(path.join(dir, "public/index.html"), "utf8")
      for (const markup of rendered) expect(html).toContain(markup)
    })
  })

  describe("develop", () => {
    let dir: string
    let child: ChildProcess | undefined
    const url = `http://localhost:${PORT}`
    beforeAll(async () => {
      dir = createSite("tsconfig-paths-develop", { files, modules: "goatly" })
      child = await startDevelop(dir, { port: PORT })
    })
    afterAll(async () => {
      await stopProcess(child)
      removeSite(dir)
    })

    it("resolves them in server rendering", async () => {
      const html = await (await fetch(`${url}/`, { headers: { accept: "text/html" } })).text()
      for (const markup of rendered) expect(html).toContain(markup)
    })

    it("resolves them in the page module for the browser", async () => {
      const res = await fetch(`${url}/src/pages/index.jsx`)
      expect(res.status).toBe(200)
      const code = await res.text()
      expect(code).toContain('from "/src/components/hello.jsx"')
      expect(code).toContain('from "/src/components/greeting.ts"')
    })
  })
})
