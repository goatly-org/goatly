import type { ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createSite, freePort, removeSite, startDevelop, stopProcess } from "./e2e-helpers"

/**
 * Dev SSR loads dependencies with Node (externals). A package with code that only a bundler
 * accepts – an ES module with extensionless imports (react-timeago), a `require()` of CSS
 * (react-spinkit) – fails there, while the build, which bundles every dependency, works. The error
 * names the package and the gatsby-config setting that bundles it in develop too.
 */

const PORT = await freePort()

const page = (lib: string) => `import * as React from "react"
import value from "${lib}"
export default function Page() {
  return <p id="row">{String(value)}</p>
}
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "ssr-externals-site", private: true }),
  "gatsby-config.js": `module.exports = { trailingSlash: "always" }\n`,
  "node_modules/esm-extensionless/package.json": JSON.stringify({
    name: "esm-extensionless",
    type: "module",
    main: "index.js",
  }),
  "node_modules/esm-extensionless/index.js": `export { default } from "./value"\n`,
  "node_modules/esm-extensionless/value.js": `export default "esm"\n`,
  "node_modules/css-require/package.json": JSON.stringify({
    name: "css-require",
    main: "index.js",
  }),
  "node_modules/css-require/index.js": `require("./style.css")\nmodule.exports = "css"\n`,
  "node_modules/css-require/style.css": `.spinner { color: red }\n`,
  "src/pages/esm.jsx": page("esm-extensionless"),
  "src/pages/css.jsx": page("css-require"),
}

describe("e2e: develop explains a dependency that Node can't load", () => {
  let dir: string
  let child: ChildProcess | undefined
  let output = ""

  beforeAll(async () => {
    dir = createSite("ssr-externals-site", { files, modules: "goatly" })
    child = await startDevelop(dir, { port: PORT, onOutput: (text) => (output += text) })
  })
  afterAll(async () => {
    await stopProcess(child)
    removeSite(dir)
  })

  for (const [pathname, name] of [
    ["/esm/", "esm-extensionless"],
    ["/css/", "css-require"],
  ] as const)
    it(`names ${name} and ssr.noExternal`, async () => {
      const res = await fetch(`http://localhost:${PORT}${pathname}`, {
        headers: { accept: "text/html" },
      })
      const hint = `vite: { ssr: { noExternal: ["${name}"] } }`
      const html = await res.text()
      await expect.poll(() => output.includes(hint) || html.includes(hint)).toBe(true)
    })
})
