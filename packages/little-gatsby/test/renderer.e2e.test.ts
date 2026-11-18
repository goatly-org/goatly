import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { validateRendererConfig } from "../src/node/renderer"

/**
 * The `renderer` option of gatsby-config: a site with a renderer of its own that wraps the
 * built-in React one, so every part of the interface leaves a trace in the build output – the
 * three runtime modules, the Vite additions and the Node hooks (in the main thread and in render
 * worker threads).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
/** more pages than the build renders in-process, so render worker threads start */
const PAGES = 160

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "renderer-site", private: true, type: "module" }),
  "gatsby-config.mjs": `export default {
  trailingSlash: "always",
  renderWorkers: 2,
  renderer: { name: "marked", module: "./marked-renderer/index.mjs", options: { label: "from-options" } },
}
`,
  "gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
// resolved and rewritten by the renderer's Node hooks, in the main thread
import label from "marked-renderer/label"
export const createPages = ({ actions }) => {
  for (let i = 1; i <= ${PAGES}; i++)
    actions.createPage({ path: "/p" + i + "/", component: path.resolve("src/templates/page.jsx"), context: { i } })
}
export const onPostBuild = () => fs.writeFileSync("public/node-label.txt", label)
`,
  "src/templates/page.jsx": `import label from "marked-renderer/label"
export default function Page({ pageContext }) {
  return <p id="label">{pageContext.i}: {label}</p>
}
export const Head = ({ pageContext }) => <title>{"Page " + pageContext.i}</title>
`,
  "src/pages/index.jsx": `export default function Index() {
  return <h1>Index</h1>
}
`,

  // ---- the renderer ---------------------------------------------------------------------------
  "marked-renderer/index.mjs": `import path from "node:path"
const here = import.meta.dirname
const nodeLabel = path.join(here, "label-node.mjs")
export default (options, { root }) => ({
  name: "marked",
  runtime: {
    shared: path.join(here, "shared.js"),
    server: path.join(here, "server.js"),
    client: path.join(here, "client.js"),
  },
  vite: ({ stage, isBuild }) => ({
    dedupe: ["react", "react-dom"],
    ssrExternal: isBuild
      ? ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "react/jsx-dev-runtime"]
      : undefined,
    plugins: [
      {
        name: "marked-renderer",
        enforce: "pre",
        // the browser bundle gets the label from this plugin, the SSR bundle leaves it to Node
        // (where the Node hooks below resolve it)
        resolveId: (id) =>
          id !== "marked-renderer/label"
            ? null
            : stage === "build-html"
              ? { id, external: true }
              : "\\0marked-label",
        load: (id) =>
          id === "\\0marked-label"
            ? "export default " + JSON.stringify(options.label + " (browser, root " + path.basename(root) + ")")
            : null,
      },
    ],
  }),
  nodeHooks: {
    resolve: (specifier) => (specifier === "marked-renderer/label" ? nodeLabel : undefined),
    load: {
      filter: /\\/marked-renderer\\/label-node\\.mjs$/,
      transform: (file, code) => code.replace("LABEL", options.label + " (node)"),
    },
  },
})
`,
  "marked-renderer/label-node.mjs": `export default "LABEL"\n`,
  "marked-renderer/shared.js": `export const headMode = "portal"\n`,
  "marked-renderer/server.js": `import * as react from "gatsby/runtime/renderers/react-server"
export const renderBody = async (element, options) => {
  const { html, head } = await react.renderBody(element, options)
  return { html: html + "<!--marked:body-->", head }
}
export const splitBody = react.splitBody
export const renderHead = (element) => {
  const { html, head } = react.renderHead(element)
  return { html, head: head + '<meta name="marked-head" content="1"/>' }
}
export const renderDocument = (element) =>
  react.renderDocument(element).replace("<html", '<html data-renderer="marked"')
`,
  "marked-renderer/client.js": `import { mount as reactMount } from "gatsby/runtime/renderers/react-client"
export const mount = (element, container, options) => {
  window.__markedRendererMounted = true
  reactMount(element, container, options)
}
`,
}

/** A site of its own in a temporary directory, with the kitchen-sink fixture's node_modules. */
function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-renderer-"))
  fs.symlinkSync(
    fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

describe("e2e: a renderer from gatsby-config", () => {
  let dir: string
  let log: string
  const read = (file: string) => fs.readFileSync(path.join(dir, "public", file), "utf8")
  beforeAll(() => {
    dir = createSite()
    log = execFileSync(process.execPath, [bin, "build"], {
      cwd: dir,
      stdio: "pipe",
      encoding: "utf8",
    })
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("renders in worker threads", () => {
    expect(log).toMatch(/2 workers/)
  })

  it("renders the body, the Head export and the document with the renderer's server module", () => {
    for (const i of [1, PAGES]) {
      const html = read(`p${i}/index.html`)
      expect(html).toContain('<html data-renderer="marked"')
      expect(html).toContain("<!--marked:body--></div>")
      // "portal" head mode (set by the shared module, although the site has React 19): the Head
      // export is rendered on its own, and what renderHead hoisted goes into <head> too
      expect(html).toContain('<meta name="marked-head" content="1"/>')
      expect(html).toContain(`<title data-gatsby-head="true">Page ${i}</title>`)
    }
  })

  it("applies the Node hooks in render workers and in the main thread", () => {
    expect(read("p7/index.html")).toContain(
      '<p id="label">7<!-- -->: <!-- -->from-options (node)</p>',
    )
    expect(read("node-label.txt")).toBe("from-options (node)")
  })

  it("bundles the renderer's client module and Vite plugins into the browser bundle", () => {
    const assets = path.join(dir, "public/assets")
    const js = fs
      .readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .map((f) => fs.readFileSync(path.join(assets, f), "utf8"))
      .join("\n")
    expect(js).toContain("__markedRendererMounted")
    expect(js).toContain(`from-options (browser, root ${path.basename(dir)})`)
    expect(js).not.toContain("from-options (node)")
  })
})

describe("renderer option validation", () => {
  it("accepts a descriptor and nothing", () => {
    expect(validateRendererConfig(undefined)).toEqual([])
    expect(validateRendererConfig({ name: "x", module: "x-renderer" })).toEqual([])
  })
  it("names what is wrong", () => {
    expect(validateRendererConfig(() => {})).toHaveLength(1)
    expect(validateRendererConfig({ name: "x" })).toEqual(['"renderer.module" must be a string'])
    expect(validateRendererConfig({ module: 1 })).toHaveLength(2)
  })
})
