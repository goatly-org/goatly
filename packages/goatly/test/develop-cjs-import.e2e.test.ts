import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeSite, stopProcess, waitForOutput, freePort } from "./e2e-helpers"

/**
 * `import` of a CommonJS file of the site in develop: the dev server converts the file to an ES
 * module and rewrites the imports of it for what the file is (named imports of a module whose
 * exports it can't name become a default import and a destructuring). When the file is rewritten
 * in the other form, or its exports change, while develop runs, the modules that import it are
 * transformed again (Vite keeps their transform otherwise: their imports would be the old ones).
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()

/** the imported file in its forms */
const forms = {
  // exports that the dev server can't name (a value computed at run time)
  commonJs: `const build = () => ({ answer: "CommonJS", kind: "object" })\nmodule.exports = build()\n`,
  esModule: `export const answer = "ES module"\nexport const kind = "module"\n`,
  // compiled from an ES module (Babel, tsc): `default` is `exports.default`
  compiled: `Object.defineProperty(exports, "__esModule", { value: true })\nexports.answer = "compiled"\nexports.kind = "compiled"\nexports.default = "compiled default"\n`,
}

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "cjs-import-site", private: true }),
  "gatsby-config.js": `module.exports = { trailingSlash: "always" }\n`,
  "src/lib/imported.js": forms.commonJs,
  "src/pages/index.jsx": `import * as React from "react"
import { answer, kind } from "../lib/imported"
export default function Index() {
  return <main><p id="row">{answer} {kind}</p></main>
}
`,
}

describe("e2e: develop follows a CommonJS file that the site imports", () => {
  let dir: string
  let child: ChildProcess | undefined
  const url = `http://localhost:${PORT}/`
  const row = async () => {
    const html = await (await fetch(url, { headers: { accept: "text/html" } })).text()
    return /<p id="row">(.*?)<\/p>/.exec(html)?.[1]?.replace(/<!-- -->/g, "") ?? "(no row)"
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cjs-import-site-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
    })
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(dir)
  })

  /** (a save of its own: the watcher reports one change of a file per 50 ms) */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 300))

  it("renders the named imports of a CommonJS module", async () => {
    expect(await row()).toBe("CommonJS object")
  })

  it("follows the file into each form and back (the page is not touched)", async () => {
    const file = path.join(dir, "src/lib/imported.js")
    for (const [content, want] of [
      [forms.esModule, "ES module module"],
      [forms.commonJs, "CommonJS object"],
      [forms.compiled, "compiled compiled"],
      [forms.esModule, "ES module module"],
    ] as const) {
      await pause()
      fs.writeFileSync(file, content)
      await expect.poll(row, { timeout: 10_000 }).toBe(want)
    }
  })
})
