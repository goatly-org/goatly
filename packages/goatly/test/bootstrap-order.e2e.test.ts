import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { removeSite } from "./e2e-helpers"

const pkgDir = path.resolve(import.meta.dirname, "..")

/** a site whose gatsby-node records the order of the bootstrap APIs (in `api-order.json`) */
const gatsbyNode = `import fs from "node:fs"
const calls = []
const record = (api, extra = {}) => {
  calls.push({ api, ...extra })
  fs.writeFileSync("api-order.json", JSON.stringify(calls))
}
let typesDefined = false
export const onPreBootstrap = () => record("onPreBootstrap")
export const createSchemaCustomization = ({ actions, createContentDigest }) => {
  actions.createTypes("type Item implements Node @dontInfer { title: String! }")
  // a node created here is not stale: it survives the GC after sourcing
  const data = { title: "from createSchemaCustomization" }
  actions.createNode({ id: "item-0", ...data, internal: { type: "Item", contentDigest: createContentDigest(data) } })
  typesDefined = true
  record("createSchemaCustomization")
}
export const sourceNodes = ({ actions, createContentDigest }) => {
  record("sourceNodes", { typesDefined, command: process.env.gatsby_executing_command })
  const data = { title: "one" }
  actions.createNode({ id: "item-1", ...data, internal: { type: "Item", contentDigest: createContentDigest(data) } })
}
export const onCreateNode = ({ node }) => {
  if (node.id === "item-1") record("onCreateNode", { typesDefined })
}
export const createResolvers = () => record("createResolvers")
export const onPostBootstrap = ({ getNodesByType }) =>
  record("onPostBootstrap", { items: getNodesByType("Item").map((n) => n.id).sort() })
`

describe("e2e: bootstrap order", () => {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-bootstrap-order-"))
  afterAll(() => removeSite(site))

  it("runs createSchemaCustomization before sourceNodes, like Gatsby, and sets gatsby_executing_command", () => {
    fs.writeFileSync(
      path.join(site, "package.json"),
      JSON.stringify({ name: "bootstrap-order-site", private: true, type: "module" }),
    )
    fs.writeFileSync(path.join(site, "gatsby-config.mjs"), "export default {}\n")
    fs.writeFileSync(path.join(site, "gatsby-node.mjs"), gatsbyNode)
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { bootstrap } = await import(${JSON.stringify(
          pathToFileURL(path.join(pkgDir, "dist/node/bootstrap.js")).href,
        )})
await bootstrap({ directory: process.cwd(), command: "develop", skipPages: true })
process.exit(0)`,
      ],
      {
        cwd: site,
        stdio: "pipe",
        env: {
          ...process.env,
          NODE_ENV: "development",
          GOATLY_SILENT: "1",
          gatsby_executing_command: undefined,
        },
      },
    )
    const calls = JSON.parse(fs.readFileSync(path.join(site, "api-order.json"), "utf8"))
    expect(calls).toEqual([
      { api: "onPreBootstrap" },
      { api: "createSchemaCustomization" },
      { api: "sourceNodes", typesDefined: true, command: "develop" },
      { api: "onCreateNode", typesDefined: true },
      { api: "createResolvers" },
      { api: "onPostBootstrap", items: ["item-0", "item-1"] },
    ])
  })
})
