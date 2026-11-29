import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { execFileSync, spawnSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { validateRendererConfig } from "../src/node/renderer"
import { bunPathFilter, esmOnly } from "../src/node/compat/module-hooks"

/**
 * The `renderer` option of gatsby-config: a site with a renderer of its own that wraps the
 * built-in React one, so every part of the interface leaves a trace in the build output – the
 * three runtime modules, the Vite additions and the Node hooks (in the main thread and in render
 * worker threads).
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
/** The site is built with Node, and with Bun as well when it is installed (CI's Bun job). */
const bunInstalled = spawnSync("bun", ["--version"]).status === 0
const RUNTIMES = bunInstalled ? ["node", "bun"] : ["node"]
// queries (and HTML) in query workers, which evaluate gatsby-config again
const queryWorkers = { LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1" }
// queries in the main thread, HTML in render workers
const renderWorkers = { LITTLE_GATSBY_PARALLEL_QUERIES: "false" }
const build = (runtime: string, cwd: string, workers: Record<string, string> = queryWorkers) => {
  const options = {
    cwd,
    env: { ...process.env, ...workers },
    stdio: "pipe",
    encoding: "utf8",
  } as const
  return runtime === "bun"
    ? execFileSync("bun", ["--bun", bin, "build"], options)
    : execFileSync(process.execPath, [bin, "build"], options)
}

/** more pages than the build renders in-process, so render worker threads start */
const PAGES = 160

const config = (nodeSuffix: string) => `import { isMainThread } from "node:worker_threads"
export default {
  trailingSlash: "always",
  renderWorkers: 2,
  plugins: ["./vendor/node_modules/cjs-plugin"],
  renderer: {
    name: "marked",
    // a package "imports" entry with only the "import" condition: resolved like import does
    module: "#marked-renderer",
    // (query workers evaluate this again, but must use the main thread's options)
    options: {
      label: "from-options",
      nodeSuffix: isMainThread ? ${JSON.stringify(nodeSuffix)} : "(evaluated in a worker)",
    },
  },
}
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "renderer-site",
    private: true,
    type: "module",
    imports: { "#marked-renderer": { import: "./marked-renderer/index.ts" } },
  }),
  "gatsby-config.mjs": config("(node)"),
  "gatsby-node.mjs": `import fs from "node:fs"
import path from "node:path"
// resolved and rewritten by the renderer's Node hooks, in the main thread
import label from "marked-renderer/label"
// mapped to a CommonJS file (on Bun through a module that re-exports it)
import cjsValue from "marked-renderer/cjs-value"
// an alias for a specifier the renderer provides (ownedSpecifiers): ignored
export const onCreateWebpackConfig = ({ actions }) =>
  actions.setWebpackConfig({ resolve: { alias: { "marked-renderer/label": path.resolve("src/templates/wrong.js") } } })
export const createPages = ({ actions }) => {
  for (let i = 1; i <= ${PAGES}; i++)
    actions.createPage({ path: "/p" + i + "/", component: path.resolve("src/templates/page.jsx"), context: { i } })
}
export const onPostBuild = () => fs.writeFileSync("public/node-label.txt", label + " | " + cjsValue.value)
`,
  "src/templates/page.jsx": `import label from "marked-renderer/label"
export default function Page({ pageContext }) {
  return <p id="label">{pageContext.i}: {label}</p>
}
export const Head = ({ pageContext }) => <title>{"Page " + pageContext.i}</title>
`,
  // a plugin that renders one page itself: the renderer's splitBody gets its markup
  "gatsby-ssr.js": `import { renderToString } from "react-dom/server"
export const replaceRenderer = ({ pathname, bodyComponent, replaceBodyHTMLString }) => {
  if (pathname === "/p2/") replaceBodyHTMLString(renderToString(bodyComponent))
}
`,
  "src/templates/wrong.js": `export default "WRONG-ALIAS"\n`,
  // a CommonJS plugin from node_modules (imported natively, as gatsby-source-filesystem) that
  // require()s an ES module with imports of its own while the renderer's Node load hook is
  // registered: Node.js before 22.22.3, 23.x, 24 before 24.11.1 and 25.0 fail ("request for
  // './node/gql.js' is not in cache" / "module is not linked", nodejs/node#59679 and its
  // follow-ups), hence the engines range
  "vendor/node_modules/cjs-plugin/package.json": JSON.stringify({ name: "cjs-plugin" }),
  "vendor/node_modules/cjs-plugin/gatsby-node.js": `const fs = require("node:fs")
const { GraphQLString } = require("gatsby/graphql")
exports.onPostBuild = () => fs.writeFileSync("public/cjs-plugin.txt", GraphQLString.name)
`,
  "src/pages/index.jsx": `export default function Index() {
  return <h1>Index</h1>
}
`,

  // ---- the renderer ---------------------------------------------------------------------------
  // TypeScript with an extensionless import, loaded like gatsby-node files
  "marked-renderer/paths.ts": `import path from "node:path"
export const here: string = import.meta.dirname
export const nodeLabel: string = path.join(here, "label-node.mjs")
`,
  "marked-renderer/index.ts": `import path from "node:path"
import { here, nodeLabel } from "./paths"
interface Options { label: string; nodeSuffix: string }
export default (options: Options, { root, reporter }: { root: string; reporter: any }) => {
  // (the reporter's methods work detached)
  const { info } = reporter
  info("marked: factory ran with " + options.label)
  return {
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
    ownedSpecifiers: ["marked-renderer/label"],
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
    // a method that uses its object
    files: { "marked-renderer/label": nodeLabel, "marked-renderer/cjs-value": path.join(here, "cjs-value.cjs") },
    resolve(specifier: string) {
      return this.specifiers.includes(specifier) ? this.files[specifier] : undefined
    },
    specifiers: ["marked-renderer/label", "marked-renderer/cjs-value"],
    load: {
      // anchored to the absolute path with forward slashes; it also matches a CommonJS file the
      // transform leaves alone ("g": a stateful flag, tested once per file)
      filter: new RegExp("^" + here.replace(/\\\\/g, "/").replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&") + "/(label-node\\\\.mjs|suffix\\\\.mjs|helper\\\\.cjs)$", "g"),
      transform: (file, code) =>
        file.endsWith("suffix.mjs") ? code.replace("SUFFIX", "+") :
        file === nodeLabel ? code.replace("LABEL", options.label + " " + options.nodeSuffix) : undefined,
    },
  },
  }
}
`,
  // (suffix.mjs loads right after label-node.mjs: both match the filter)
  "marked-renderer/label-node.mjs": `import { suffix } from "./suffix.mjs"\nimport helper from "./helper.cjs"\nexport default "LABEL" + suffix + helper.suffix\n`,
  "marked-renderer/suffix.mjs": `export const suffix = "SUFFIX"\n`,
  "marked-renderer/helper.cjs": `module.exports = { suffix: "!" }\n`,
  "marked-renderer/cjs-value.cjs": `module.exports = { value: "cjs" }\n`,
  "marked-renderer/shared.js": `export const headMode = "portal"\n`,
  // (core's runtime by a name the site did not install it under: Vite's alias resolves it)
  "marked-renderer/server.js": `import * as react from "little-gatsby/runtime/renderers/react-server"
export const renderBody = async (element, options) => {
  const { html, head } = await react.renderBody(element, options)
  return { html: html + "<!--marked:body-->", head }
}
export const splitBody = (html) => {
  const { html: body, head } = react.splitBody(html)
  return { html: body + "<!--marked:split-->", head }
}
export const renderHead = (element) => {
  const { html, head } = react.renderHead(element)
  return { html, head: head + '<meta name="marked-head" content="1"/>' }
}
// (with its own doctype)
export const renderDocument = (element) =>
  "<!DOCTYPE html>" + react.renderDocument(element).replace("<html", '<html data-renderer="marked"')
`,
  "marked-renderer/client.js": `import { mount as reactMount } from "little-gatsby/runtime/renderers/react-client.js"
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

describe.each(RUNTIMES)("e2e: a renderer from gatsby-config (%s)", (runtime) => {
  let dir: string
  let log: string
  const read = (file: string) => fs.readFileSync(path.join(dir, "public", file), "utf8")
  beforeAll(() => {
    dir = createSite()
    log = build(runtime, dir)
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("renders in worker threads", () => {
    expect(log).toMatch(/2 workers/)
  })

  it("gives the factory a reporter whose methods work detached", () => {
    expect(log).toContain("marked: factory ran with from-options")
  })

  it("ignores onCreateWebpackConfig aliases for the renderer's own specifiers", () => {
    expect(read("p7/index.html")).not.toContain("WRONG-ALIAS")
    const assets = path.join(dir, "public/assets")
    for (const f of fs.readdirSync(assets))
      expect(fs.readFileSync(path.join(assets, f), "utf8"), f).not.toContain("WRONG-ALIAS")
  })

  it("renders the body, the Head export and the document with the renderer's server module", () => {
    for (const i of [1, PAGES]) {
      const html = read(`p${i}/index.html`)
      expect(html).toContain('<html data-renderer="marked"')
      // the renderer wrote the doctype: not a second one
      expect(html.match(/<!doctype/gi)).toHaveLength(1)
      expect(html).toContain("<!--marked:body--></div>")
      expect(html).not.toContain("marked:split")
      // "portal" head mode (set by the shared module, although the site has React 19): the Head
      // export is rendered on its own and marked for the browser head sync; what renderHead
      // hoisted goes into <head> too, unmarked (the renderer manages it in the browser)
      const head = html.slice(0, html.indexOf("</head>"))
      expect(head).toContain('<meta name="marked-head" content="1"/>')
      expect(head).toContain(`<title data-gatsby-head="true">Page ${i}</title>`)
    }
  })

  it("gives the markup of a replaceRenderer plugin to the renderer's splitBody", () => {
    const html = read("p2/index.html")
    expect(html).toContain("<!--marked:split--></div>")
    expect(html).not.toContain("marked:body")
  })

  it("leaves the renderer's SSR externals to the runtime", () => {
    const ssrDir = path.join(dir, ".cache/page-ssr")
    const ssr = fs
      .readdirSync(ssrDir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => fs.readFileSync(path.join(ssrDir, f), "utf8"))
      .join("\n")
    expect(ssr).toMatch(/from ["']react-dom\/server["']/)
  })

  it("applies the Node hooks in render workers and in the main thread", () => {
    expect(read("p7/index.html")).toContain(
      '<p id="label">7<!-- -->: <!-- -->from-options (node)+!</p>',
    )
    expect(read("node-label.txt")).toBe("from-options (node)+! | cjs")
  })

  it("loads a CommonJS plugin that requires an ES module while the Node hooks are registered", () => {
    expect(read("cjs-plugin.txt")).toBe("String")
  })

  it("renders the pages again when only an option of the Node hooks changed", () => {
    // the bundles are the same, so only the renderer's part of the HTML cache key notices
    fs.writeFileSync(path.join(dir, "gatsby-config.mjs"), config("(node, changed)"))
    // (this build renders the pages in render workers, the first one in query workers)
    expect(build(runtime, dir, renderWorkers)).toMatch(/build static HTML for pages .* 2 workers/)
    expect(read("p7/index.html")).toContain("from-options (node, changed)+!</p>")
    fs.writeFileSync(path.join(dir, "gatsby-config.mjs"), config("(node)"))
    build(runtime, dir)
    expect(read("p7/index.html")).toContain("from-options (node)+!</p>")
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
    // worker threads get a structured clone of it
    expect(validateRendererConfig({ name: "x", module: "y", options: { f() {} } })).toEqual([
      expect.stringMatching(/^"renderer.options" must be plain data/),
    ])
    // (structuredClone takes it, but the HTML cache key cannot serialize it)
    const bytes = new SharedArrayBuffer(4)
    expect(validateRendererConfig({ name: "x", module: "y", options: { bytes } })).toHaveLength(1)
  })
})

describe("Bun load filter", () => {
  it("leaves out .cjs/.cts files and keeps matching anywhere or at the filter's own anchor", () => {
    const anywhere = esmOnly(/marked\/(a\.js|b\.cjs|c\.cts|d\.ts)$/g)
    expect(anywhere.flags).toBe("")
    expect(anywhere.test("/site/marked/a.js")).toBe(true)
    expect(anywhere.test("/site/marked/d.ts")).toBe(true)
    expect(anywhere.test("/site/marked/b.cjs")).toBe(false)
    expect(anywhere.test("/site/marked/c.cts")).toBe(false)
    expect(anywhere.test("/site/other/a.js")).toBe(false)
    const anchored = esmOnly(/^\/site\/marked\/a\.js$/i)
    expect(anchored.test("/SITE/marked/a.js")).toBe(true)
    expect(anchored.test("/x/site/marked/a.js")).toBe(false)
  })
})

describe("Bun load filter on Windows", () => {
  it("matches native (backslashed) paths where the filter is written for slashes", () => {
    const filter = esmOnly(/^D:\/site\/(a\.mjs|[^/]+\/b\.js)$/i)
    const win = bunPathFilter(filter, "win32")
    expect(win.test("D:\\site\\a.mjs")).toBe(true)
    expect(win.test("d:/site/a.mjs")).toBe(true)
    expect(win.test("D:\\site\\x\\b.js")).toBe(true)
    // ([^/] keeps excluding both separators)
    expect(win.test("D:\\site\\x\\y\\b.js")).toBe(false)
    expect(win.test("D:\\site\\a.cjs")).toBe(false)
    expect(win.test("D:\\other\\a.mjs")).toBe(false)
    expect(bunPathFilter(filter, "linux")).toBe(filter)
  })
})

describe("Node load filter", () => {
  it("transforms every matching module, also with a stateful (g) filter", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-load-filter-"))
    try {
      for (const name of ["a", "b", "c"])
        fs.writeFileSync(path.join(dir, `${name}.mjs`), `export default "original"\n`)
      fs.writeFileSync(
        path.join(dir, "main.mjs"),
        `import a from "./a.mjs"\nimport b from "./b.mjs"\nimport c from "./c.mjs"\nconsole.log([a, b, c].join(" "))\n`,
      )
      const hooks = pathToFileURL(path.join(pkgDir, "dist/node/compat/module-hooks.js")).href
      const script = `import { setRendererNodeHooks } from ${JSON.stringify(hooks)}
setRendererNodeHooks({
  load: { filter: /\\/[abc]\\.mjs$/g, transform: (file, code) => code.replace("original", "transformed") },
})
await import(${JSON.stringify(pathToFileURL(path.join(dir, "main.mjs")).href)})
`
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
      })
      expect(out.trim()).toBe("transformed transformed transformed")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
