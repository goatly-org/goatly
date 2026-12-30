import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { bin, createSite, removeSite, writeFiles } from "./e2e-helpers"
import { execFile } from "./exec"

/**
 * An adapter in builds: it restores and stores the cache, gets the routes and headers, and may move
 * files in public/, as gatsby-adapter-netlify does (this one records what it got).
 */

const adapter = `const fs = require("fs")
Object.defineProperty(exports, "__esModule", { value: true })
exports.default = () => ({
  name: "test-adapter",
  cache: {
    restore({ directories }) {
      if (!fs.existsSync("stored")) return false
      for (const d of directories) fs.cpSync("stored/" + d, d, { recursive: true })
      return true
    },
    store({ directories }) {
      fs.rmSync("stored", { recursive: true, force: true })
      for (const d of directories) fs.cpSync(d, "stored/" + d, { recursive: true })
    },
  },
  config: () => ({ pluginsToDisable: ["disabled-plugin"], supports: { trailingSlash: ["never"] } }),
  adapt({ routesManifest, headerRoutes, functionsManifest, remoteFileAllowedUrls, trailingSlash }) {
    fs.writeFileSync("adapted.json", JSON.stringify({ routesManifest, headerRoutes, functionsManifest, remoteFileAllowedUrls, trailingSlash }))
    if (fs.existsSync("public/app/index.html")) fs.renameSync("public/app/index.html", "public/app/moved.html")
  },
})
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "adapter-site", private: true }),
  "adapter.js": adapter,
  "gatsby-config.js": `module.exports = {
  plugins: ["disabled-plugin"],
  adapter: process.env.NETLIFY ? undefined : require("./adapter").default(),
  headers: [{ source: "/*", headers: [{ key: "x-site", value: "1" }] }],
}
`,
  "gatsby-node.js": `exports.createPages = ({ actions }) => {
  actions.createRedirect({ fromPath: "/old/", toPath: "/", isPermanent: true })
  actions.createPage({ path: "/app/", matchPath: "/app/*", component: require.resolve("./src/app.jsx") })
}
`,
  "plugins/disabled-plugin/package.json": JSON.stringify({ name: "disabled-plugin" }),
  // (loaded in the build, its query workers and the bundler's process: none may run it)
  "plugins/disabled-plugin/gatsby-node.js": `exports.onPluginInit = () => {
  require("fs").appendFileSync("disabled-plugin-ran", "x")
}
`,
  "src/pages/index.jsx": `import React from "react"
import { graphql } from "gatsby"
export default ({ data }) => <main>{data.site.id}</main>
export const query = graphql\`{ site { id } }\`
`,
  "src/pages/about.jsx": `import React from "react"
import { graphql } from "gatsby"
export default ({ data }) => <main>{data.site.id}</main>
export const query = graphql\`{ site { id } }\`
`,
  "src/app.jsx": `import React from "react"
export default () => <main>app one</main>
`,
}

describe("e2e: adapters", () => {
  let dir: string
  beforeAll(() => {
    dir = createSite("adapter", { files, modules: "goatly" })
  })
  afterAll(() => removeSite(dir))

  const build = (env: NodeJS.ProcessEnv = {}) =>
    String(
      execFile(process.execPath, [bin, "build"], {
        cwd: dir,
        env: { ...process.env, NETLIFY: "", NETLIFY_LOCAL: "", ...env },
      }),
    )
  const at = (file: string) => path.join(dir, file)
  const read = (file: string) => fs.readFileSync(at(file), "utf8")

  it("runs the adapter of gatsby-config, without the plugins it disables", () => {
    // (query workers load the plugins, too)
    const output = build({ GOATLY_PARALLEL_QUERY_THRESHOLD: "1", GOATLY_WORKERS: "2" })
    expect(output).toMatch(/2 workers/)
    const adapted = JSON.parse(read("adapted.json"))
    const route = (p: string) => adapted.routesManifest.find((r: any) => r.path === p)
    expect(route("/")).toMatchObject({ type: "static", filePath: "public/index.html" })
    expect(route("/app/*/")).toMatchObject({ type: "static", filePath: "public/app/index.html" })
    expect(route("/old/")).toMatchObject({ type: "redirect", toPath: "/", status: 301 })
    expect(adapted.headerRoutes[0].path).toBe("/*")
    expect(adapted.headerRoutes[0].headers).toContainEqual({ key: "x-site", value: "1" })
    // the bundles, by their names in Vite's manifest
    expect(adapted.headerRoutes.some((r: any) => /^\/assets\/app-[\w-]+\.js$/.test(r.path))).toBe(
      true,
    )
    expect(adapted).toMatchObject({
      functionsManifest: [],
      remoteFileAllowedUrls: [],
      trailingSlash: "always",
    })
    expect(fs.existsSync(at("disabled-plugin-ran"))).toBe(false)
    // the cache is stored before the adapter moves files
    expect(fs.existsSync(at("public/app/moved.html"))).toBe(true)
    expect(fs.existsSync(at("stored/public/app/index.html"))).toBe(true)
  })

  it("starts from the cache the adapter restores", () => {
    for (const d of [".cache", "public"]) fs.rmSync(at(d), { recursive: true })
    const output = build()
    expect(output).toMatch(/run page queries.*3 unchanged/)
    expect(output).toContain("Using test-adapter adapter")
    expect(read("public/index.html")).toContain("<main")
  })

  it("writes a changed page whose file the adapter moved away", () => {
    fs.rmSync(at("stored"), { recursive: true })
    writeFiles(dir, { "src/app.jsx": files["src/app.jsx"]!.replace("one", "two") })
    build()
    expect(read("public/app/moved.html")).toContain("app two")
  })

  it("picks the adapter of the host when the site has it installed", () => {
    expect(build({ NETLIFY: "true" })).toContain('Add "gatsby-adapter-netlify"')
    writeFiles(dir, {
      "node_modules/gatsby-adapter-netlify/package.json": JSON.stringify({
        name: "gatsby-adapter-netlify",
      }),
      "node_modules/gatsby-adapter-netlify/index.js": adapter,
    })
    expect(build({ NETLIFY: "true" })).toContain("Using test-adapter adapter")
  })

  it.each([
    ["ts", 'import adapter from "gatsby-adapter-netlify"', "adapter()"],
    ["mjs", 'import adapter from "gatsby-adapter-netlify"', "adapter()"],
    // (as Node imports it. Bun's import is the function alone)
    ...(process.versions.bun
      ? []
      : [["mjs", 'import adapter from "gatsby-adapter-netlify"', "adapter.default()"]]),
    ["js", 'const adapter = require("gatsby-adapter-netlify").default', "adapter()"],
  ])("takes an adapter compiled to CommonJS in gatsby-config.%s", (ext, load, call) => {
    fs.rmSync(at("gatsby-config.js"), { force: true })
    const config = `gatsby-config.${ext}`
    writeFiles(dir, {
      [config]: `${load}\n${ext === "js" ? "module.exports =" : "export default"} { adapter: ${call} }\n`,
    })
    expect(build()).toContain("Using test-adapter adapter")
    fs.rmSync(at(config))
  })

  it("gives Netlify's adapter a rule for the 404 page of each section", () => {
    const configOf = (name: string) =>
      `module.exports = {
  notFoundPages: ["/de"],
  adapter: { ...require("./adapter").default(), name: "${name}" },
}
`
    writeFiles(dir, {
      // (i18n plugins give the page this catch-all: no client-only route)
      "gatsby-node.js": `exports.createPages = ({ actions }) =>
  actions.createPage({ path: "/de/404/", matchPath: "/de/*", component: require.resolve("./src/app.jsx") })
`,
      "gatsby-config.js": configOf("gatsby-adapter-netlify"),
    })
    const rules = () =>
      JSON.parse(read("adapted.json")).routesManifest.filter((r: any) => r.path.startsWith("/de/*"))
    build()
    expect(rules()).toMatchObject([{ type: "redirect", toPath: "/de/404.html", status: 404 }])
    writeFiles(dir, { "gatsby-config.js": configOf("gatsby-adapter-other") })
    build()
    expect(rules()).toEqual([])
  })
})
