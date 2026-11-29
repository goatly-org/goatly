import { describe, expect, it } from "vitest"
import {
  findStyledComponentsBabelOptions,
  styledComponentsPlugin,
  toOxcStyledComponentsOptions,
} from "../src/node/vite/styled-components"
import { store } from "../src/node/redux"
import { freshState } from "./helpers"

async function run(code: string, id: string) {
  const plugin: any = styledComponentsPlugin({ displayName: true, fileName: true, namespace: "" })
  if (!plugin.transform.filter.id.test(id)) return null
  return plugin.transform.handler.call({}, code, id)
}

describe("styled-components transform (babel-plugin-styled-components replacement)", () => {
  it("uses the registration of the current stage, merged like Gatsby's babelrc reducer", () => {
    freshState()
    const name = "/x/node_modules/babel-plugin-styled-components/lib/index.js"
    const register = (stage: string | undefined, options: Record<string, unknown>) =>
      store.dispatch({ type: "SET_BABEL_PLUGIN", payload: { name, stage, options } })
    register("build-javascript", { namespace: "client", displayName: true })
    register("build-html", { namespace: "server" })
    register("build-html", { displayName: false })
    expect(findStyledComponentsBabelOptions("build-javascript")).toEqual({
      namespace: "client",
      displayName: true,
    })
    expect(findStyledComponentsBabelOptions("build-html")).toEqual({
      namespace: "server",
      displayName: false,
    })
    // registered without a stage (= "develop" only): applies to the other stages too
    freshState()
    register(undefined, { namespace: "any" })
    expect(findStyledComponentsBabelOptions("build-html")).toEqual({ namespace: "any" })
    freshState()
    expect(findStyledComponentsBabelOptions("develop")).toBeNull()
  })

  it("maps gatsby-plugin-styled-components options and always emits component ids", () => {
    const o = toOxcStyledComponentsOptions({
      ssr: false,
      transpileTemplateLiterals: true,
      namespace: "",
    })
    expect(o).toMatchObject({ ssr: true, transpileTemplateLiterals: false, displayName: true })
    expect(o).not.toHaveProperty("namespace")
  })

  it("adds displayName and a stable componentId to site sources and compiled workspace packages", async () => {
    const tsx = await run(
      'import styled from "styled-components"\nconst Box = styled.div<{ a: number }>`color: red;`\nexport const X = () => <Box a={1} />\n',
      "/site/src/components/box.tsx",
    )
    expect(tsx.code).toContain('displayName: "box__Box"')
    expect(tsx.code).toMatch(/componentId: "sc-[a-z0-9]+-0"/)
    expect(tsx.code).toContain("<Box a={1} />") // JSX left for the React plugin

    const dist = await run(
      'import styled from "styled-components";var Layout=styled.div(["width:100%;"]);',
      "/repo/packages/design-system/dist/accordion/accordion.js",
    )
    expect(dist.code).toContain('displayName: "accordion__Layout"')
    // same input, same id (server and browser agree)
    const again = await run(
      'import styled from "styled-components";var Layout=styled.div(["width:100%;"]);',
      "/repo/packages/design-system/dist/accordion/accordion.js",
    )
    expect(again.code).toBe(dist.code)
  })

  it("skips node_modules except plugin packages and themes (like Gatsby's Babel setup) and files without styled-components", async () => {
    freshState([{ name: "gatsby-plugin-foo", resolve: "/x/node_modules/gatsby-plugin-foo" }])
    const code = 'import styled from "styled-components";var L=styled.div(["a:b;"]);'
    expect(await run(code, "/x/node_modules/lib/index.js")).toBeNull()
    expect(await run(code, "/x/node_modules/gatsby-theme-foo/a.js")).not.toBeNull()
    expect(await run(code, "/x/node_modules/gatsby-plugin-foo/src/a.js")).not.toBeNull()
    expect(await run("export const a = 1", "/site/src/a.ts")).toBeNull()
    expect(await run(code, "/site/src/a.css")).toBeNull()
  })
})
