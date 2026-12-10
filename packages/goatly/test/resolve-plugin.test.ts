import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { createPluginId, resolvePlugin } from "../src/node/plugins/resolve-plugin"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-resolve-plugin-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function writePackage(dir: string, manifest: object) {
  fs.mkdirSync(path.join(root, dir), { recursive: true })
  fs.writeFileSync(path.join(root, dir, "package.json"), JSON.stringify(manifest))
}

writePackage("node_modules/gatsby-plugin-a", { name: "gatsby-plugin-a", version: "1.2.3" })
// a replacement of a Gatsby plugin, installed under its own name and under the Gatsby plugin's
const replacement = {
  name: "@goatly/source-x",
  version: "0.1.0",
  goatly: { replaces: "gatsby-source-x" },
}
writePackage("node_modules/@goatly/source-x", replacement)
writePackage("node_modules/gatsby-source-x", replacement)
writePackage("plugins/local-plugin", {})

describe("resolvePlugin", () => {
  it("names a plugin after its package", () => {
    expect(resolvePlugin("gatsby-plugin-a", root)).toMatchObject({
      name: "gatsby-plugin-a",
      version: "1.2.3",
      id: createPluginId("gatsby-plugin-a"),
    })
    // (a local plugin without a name: its directory's)
    expect(resolvePlugin("local-plugin", root).name).toBe("local-plugin")
  })

  it("names a replacement of a Gatsby plugin after the Gatsby plugin", () => {
    for (const request of ["@goatly/source-x", "gatsby-source-x"]) {
      expect(resolvePlugin(request, root)).toMatchObject({
        name: "gatsby-source-x",
        version: "0.1.0",
        id: createPluginId("gatsby-source-x"),
      })
    }
  })
})
