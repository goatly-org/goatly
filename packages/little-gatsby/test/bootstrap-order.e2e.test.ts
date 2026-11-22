import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"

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
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Item implements Node @dontInfer { title: String! }")
  typesDefined = true
  record("createSchemaCustomization")
}
export const sourceNodes = ({ actions, createContentDigest }) => {
  record("sourceNodes", { typesDefined })
  const data = { title: "one" }
  actions.createNode({ id: "item-1", ...data, internal: { type: "Item", contentDigest: createContentDigest(data) } })
}
export const onCreateNode = ({ node }) => {
  if (node.internal.type === "Item") record("onCreateNode", { typesDefined })
}
export const createResolvers = () => record("createResolvers")
export const onPostBootstrap = () => record("onPostBootstrap")
`

describe("e2e: bootstrap order", () => {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), "lg-bootstrap-order-"))
  afterAll(() => fs.rmSync(site, { recursive: true, force: true }))

  it("runs createSchemaCustomization before sourceNodes, like Gatsby", () => {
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
        env: { ...process.env, NODE_ENV: "development", LITTLE_GATSBY_SILENT: "1" },
      },
    )
    const calls = JSON.parse(fs.readFileSync(path.join(site, "api-order.json"), "utf8"))
    expect(calls).toEqual([
      { api: "onPreBootstrap" },
      { api: "createSchemaCustomization" },
      { api: "sourceNodes", typesDefined: true },
      { api: "onCreateNode", typesDefined: true },
      { api: "createResolvers" },
      { api: "onPostBootstrap" },
    ])
  })
})
