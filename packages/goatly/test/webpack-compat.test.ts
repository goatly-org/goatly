import { afterEach, describe, expect, it, vi } from "vitest"

// onCreateWebpackConfig of a plugin that waits before it sets its stage's alias and definition
// (e.g. it reads a file first)
vi.mock("../src/node/api-runner", async () => {
  const { store } = await import("../src/node/redux")
  return {
    apiRunnerNode: async (api: string, args: { stage: string }) => {
      if (api !== "onCreateWebpackConfig") return []
      await new Promise((resolve) =>
        setTimeout(resolve, args.stage === "build-javascript" ? 20 : 5),
      )
      store.dispatch({
        type: "SET_WEBPACK_CONFIG",
        payload: {
          resolve: { alias: { [`alias-${args.stage}`]: `/${args.stage}.js` } },
          plugins: [{ definitions: { [`STAGE_${args.stage}`]: JSON.stringify(args.stage) } }],
        },
      })
      return []
    },
  }
})

const { runWebpackCompat } = await import("../src/node/vite/config")
const { resetStore, store } = await import("../src/node/redux")

describe("onCreateWebpackConfig (runWebpackCompat)", () => {
  afterEach(() => resetStore())

  it("keeps each stage's aliases and definitions when both stages run at once", async () => {
    store.dispatch({
      type: "SET_SITE_FLATTENED_PLUGINS",
      payload: [{ name: "a-plugin", nodeAPIs: ["onCreateWebpackConfig"] }] as any,
    })
    const [client, ssr] = await Promise.all([
      runWebpackCompat("build-javascript"),
      runWebpackCompat("build-html"),
    ])
    expect(client).toEqual({
      alias: { "alias-build-javascript": "/build-javascript.js" },
      define: { "STAGE_build-javascript": '"build-javascript"' },
      nullRules: [],
    })
    expect(ssr).toEqual({
      alias: { "alias-build-html": "/build-html.js" },
      define: { "STAGE_build-html": '"build-html"' },
      nullRules: [],
    })
  })
})
