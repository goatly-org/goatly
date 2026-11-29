import { describe, expect, it } from "vitest"
import { staticImageWarning } from "../src/node/vite/config"
import { store } from "../src/node/redux"
import { freshState } from "./helpers"

const babelPlugin = "/x/node_modules/gatsby-plugin-image/dist/babel-plugin-parse-static-images.js"

describe("StaticImage without little-gatsby-plugin-image", () => {
  it("warns when gatsby-plugin-image registers its Babel plugin and the add-on is missing", () => {
    freshState()
    expect(staticImageWarning()).toBeUndefined()
    store.dispatch({
      type: "SET_BABEL_PLUGIN",
      payload: { name: babelPlugin, stage: "build-html", options: { cacheDir: "/x/.cache" } },
    })
    expect(staticImageWarning()).toContain(`add "little-gatsby-plugin-image" to the plugins`)
    store.dispatch({
      type: "SET_SITE_FLATTENED_PLUGINS",
      payload: [{ name: "little-gatsby-plugin-image", resolve: "/x/node_modules/lgpi" }],
    } as any)
    expect(staticImageWarning()).toBeUndefined()
  })
})
