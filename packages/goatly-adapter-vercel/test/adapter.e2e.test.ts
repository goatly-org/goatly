import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { bin, createSite, removeSite } from "../../goatly/test/e2e-helpers"
import { execFile } from "../../goatly/test/exec"
import { request } from "./vercel"

const component = (text: string) => `import React from "react"
export default () => <main>${text}</main>
`

describe("e2e: a build for Vercel", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite("adapter-vercel", {
      modules: "goatly",
      files: {
        "package.json": JSON.stringify({ name: "adapter-vercel-site", private: true }),
        "gatsby-config.js": `module.exports = {
  pathPrefix: "/docs",
  notFoundPages: ["/de"],
  headers: [{ source: "/about", headers: [{ key: "x-about", value: "1" }] }],
}
`,
        "gatsby-node.js": `exports.createPages = ({ actions }) => {
  actions.createRedirect({ fromPath: "/old/*", toPath: "/about/", isPermanent: true })
  actions.createPage({ path: "/app/", matchPath: "/app/*", component: require.resolve("./src/app.jsx") })
  // (as the i18n plugins do)
  actions.createPage({ path: "/de/404/", matchPath: "/de/*", component: require.resolve("./src/app.jsx") })
}
`,
        "src/app.jsx": component("app"),
        "src/pages/index.jsx": component("index"),
        "src/pages/about.jsx": component("about"),
        "src/pages/404.jsx": component("not found"),
        "static/CNAME": "site.example",
      },
    })
    // (as a dependency of the site: goatly picks the adapter by itself on Vercel)
    fs.mkdirSync(path.join(dir, "node_modules/@goatly"), { recursive: true })
    fs.symlinkSync(
      path.resolve(import.meta.dirname, ".."),
      path.join(dir, "node_modules/@goatly/adapter-vercel"),
      "junction",
    )
  })
  afterAll(() => removeSite(dir))

  it.each([
    ["", []],
    ["/docs", ["--prefix-paths"]],
  ])('writes the output for the path prefix "%s"', (prefix, args) => {
    const log = String(
      execFile(process.execPath, [bin, "build", ...args], {
        cwd: dir,
        env: { ...process.env, NETLIFY: "", NETLIFY_LOCAL: "", VERCEL: "1" },
      }),
    )
    expect(log).toContain("Using @goatly/adapter-vercel adapter")
    const output = path.join(dir, ".vercel/output")
    const { version, routes } = JSON.parse(fs.readFileSync(`${output}/config.json`, "utf8"))
    expect(version).toBe(3)
    const files = (fs.readdirSync(`${output}/static`, { recursive: true }) as string[]).map(
      (f) => `/${f.replaceAll("\\", "/")}`,
    )
    const get = (url: string) => request(routes, files, `${prefix}${url}`)

    expect(get("/")).toMatchObject({ status: 200, file: `${prefix}/index.html` })
    expect(get("/about/").headers).toMatchObject({ "x-about": "1", "x-frame-options": "DENY" })
    expect(get("/about")).toMatchObject({ status: 308 })
    expect(get("/old/x")).toMatchObject({ status: 301, headers: { location: `${prefix}/about/` } })
    expect(get("/app/x/")).toMatchObject({ status: 200, file: `${prefix}/app/index.html` })
    expect(get("/x/")).toMatchObject({ status: 404, file: `${prefix}/404.html` })
    expect(get("/de/x/")).toMatchObject({ status: 404, file: `${prefix}/de/404.html` })
    expect(get("/CNAME")).toMatchObject({ status: 200, file: `${prefix}/CNAME` })
    const bundle = files.find((f) => /\/assets\/.*\.js$/.test(f))!
    expect(request(routes, files, bundle).headers["cache-control"]).toMatch(/immutable/)
    // public/ stays, for the next build
    expect(fs.existsSync(path.join(dir, "public/index.html"))).toBe(true)
  })
})
