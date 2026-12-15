import fs from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer, type ViteDevServer } from "vite"
import { store } from "../src/node/redux"
import { normalizeConfig } from "../src/node/config"
import { goatlyTransformPlugins, goatlyVitePlugin } from "../src/node/vite/plugin"
import { slash } from "../src/node/utils/paths"
import { freshState } from "./helpers"

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

/** The original line (1-based) of the first segment on a generated line (1-based) of a map. */
function originalLine(mappings: string, generatedLine: number): number | null {
  let line = 0
  for (const [i, segments] of mappings.split(";").entries()) {
    for (const segment of segments.split(",").filter(Boolean)) {
      const fields: number[] = []
      let value = 0
      let shift = 0
      for (const char of segment) {
        const digit = B64.indexOf(char)
        value += (digit & 31) << shift
        if (digit & 32) shift += 5
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1)
          value = 0
          shift = 0
        }
      }
      if (fields.length >= 3) line += fields[2]!
      if (i === generatedLine - 1 && fields.length >= 3) return line + 1
    }
  }
  return null
}

const COMPONENT = `export default function Title() {
  const data = useStaticQuery(graphql\`
    query { site { siteMetadata { title } } }
  \`)
  return <h1>{data.site.siteMetadata.title}</h1>
}
`

let dir: string
let server: ViteDevServer | undefined
beforeEach(() => {
  freshState()
  // (in the package, where the site's `react` resolves)
  const root = path.join(import.meta.dirname, "../.cache/source-map-tests")
  fs.mkdirSync(root, { recursive: true })
  dir = slash(fs.realpathSync(fs.mkdtempSync(path.join(root, "site-"))))
  fs.mkdirSync(path.join(dir, "src"))
  fs.writeFileSync(path.join(dir, "src/title.js"), COMPONENT)
  store.dispatch({ type: "SET_PROGRAM", payload: { directory: dir } } as any)
  store.dispatch({ type: "SET_SITE_CONFIG", payload: normalizeConfig({}) } as any)
})
afterEach(async () => {
  await server?.close()
  server = undefined
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("source maps in develop", () => {
  it("map the code of every transform to the source, also after a static query's import", async () => {
    const ctx = {
      command: "develop" as const,
      buildHash: "x",
      devSSR: false,
      getStaticQueryResult: () => null,
    }
    server = await createServer({
      configFile: false,
      root: dir,
      logLevel: "silent",
      appType: "custom",
      server: { middlewareMode: true, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: [goatlyVitePlugin(ctx), ...goatlyTransformPlugins(ctx)],
    })
    const result = await server.environments.client.transformRequest("/src/title.js")
    const lines = result!.code.split("\n")
    // the static query became an import, and the JSX was compiled
    expect(result!.code).toContain("virtual:goatly/static-query/")
    const call = lines.findIndex((l) => l.includes("useStaticQuery("))
    expect(call).toBeGreaterThan(-1)
    expect(originalLine((result!.map as any).mappings, call + 1)).toBe(2)
  })
})
