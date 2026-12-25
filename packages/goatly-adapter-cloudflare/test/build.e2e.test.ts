import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, expect, it } from "vitest"
import { bin, createSite, removeSite } from "../../goatly/test/e2e-helpers"
import { execFile } from "../../goatly/test/exec"
import { createHost } from "./host"

/** A build on Cloudflare, with the adapter in the site's dependencies and not in gatsby-config. */

let dir: string
beforeAll(() => {
  dir = createSite("adapter-cloudflare", {
    modules: "goatly",
    files: {
      "package.json": JSON.stringify({ name: "cloudflare-site", private: true }),
      "gatsby-config.js": `module.exports = {
  headers: [{ source: "/app/*", headers: [{ key: "x-app", value: "1" }] }],
}
`,
      "gatsby-node.js": `exports.createPages = ({ actions }) => {
  actions.createRedirect({ fromPath: "/old/", toPath: "/", isPermanent: true })
  actions.createPage({ path: "/app/", matchPath: "/app/*", component: require.resolve("./src/app.jsx") })
}
`,
      "src/app.jsx": `import React from "react"
export default () => <main>app</main>
`,
      "src/pages/index.jsx": `import React from "react"
export default () => <main>home</main>
`,
      "src/pages/app/real.jsx": `import React from "react"
export default () => <main>real</main>
`,
    },
  })
  const scope = path.join(dir, "node_modules/@goatly")
  fs.mkdirSync(scope)
  fs.symlinkSync(
    path.resolve(import.meta.dirname, ".."),
    path.join(scope, "adapter-cloudflare"),
    "dir",
  )
})
afterAll(() => removeSite(dir))

const build = () =>
  String(
    execFile(process.execPath, [bin, "build"], {
      cwd: dir,
      env: { ...process.env, NETLIFY: "", NETLIFY_LOCAL: "", WORKERS_CI: "1" },
    }),
  )
const read = (file: string) => fs.readFileSync(path.join(dir, "public", file), "utf8")

it("writes the rules for Cloudflare, the same ones in the next build", () => {
  expect(build()).toContain("Using @goatly/adapter-cloudflare adapter")
  const files = [read("_headers"), read("_redirects")] as const
  const host = createHost(...files)
  const bundle = fs.readdirSync(path.join(dir, "public/assets")).find((f) => f.endsWith(".js"))
  expect(host.headers(`/assets/${bundle}`)["cache-control"]).toMatch(/immutable/)
  expect(host.headers("/")["cache-control"]).toBeUndefined()
  expect(host.headers("/app/real/")["x-app"]).toBe("1")
  expect(host.request("/old/")).toEqual({ status: 301, to: "/" })
  expect(host.request("/app/some/route")).toEqual({ status: 200, to: "/app/" })
  expect(host.request("/app/real/")).toEqual({ status: 200, to: "/app/real/" })

  build()
  expect([read("_headers"), read("_redirects")]).toEqual(files)
})
