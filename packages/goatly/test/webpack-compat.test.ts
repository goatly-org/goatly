import { afterEach, describe, expect, it, vi } from "vitest"

/** a test's own onCreateWebpackConfig (else the one below) */
const hook = vi.hoisted(() => ({ run: undefined as undefined | ((args: any) => void) }))

// onCreateWebpackConfig of a plugin that waits before it sets its stage's alias and definition
// (e.g. it reads a file first)
vi.mock("../src/node/api-runner", async () => {
  const { store } = await import("../src/node/redux")
  return {
    apiRunnerNode: async (api: string, args: { stage: string }) => {
      if (api !== "onCreateWebpackConfig") return []
      if (hook.run) {
        hook.run({
          ...args,
          actions: {
            setWebpackConfig: setWebpackConfig(store),
            replaceWebpackConfig: (payload: any) =>
              store.dispatch({ type: "REPLACE_WEBPACK_CONFIG", payload }),
          },
        })
        return []
      }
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

const setWebpackConfig = (store: any) => (payload: unknown) =>
  store.dispatch({ type: "SET_WEBPACK_CONFIG", payload })

const { runWebpackCompat } = await import("../src/node/vite/config")
const { resetStore, store } = await import("../src/node/redux")
const { reporter } = await import("../src/node/reporter")

/** webpack's plugins, as their classes keep their options */
class ProvidePlugin {
  constructor(public definitions: Record<string, unknown>) {}
}
class DefinePlugin {
  constructor(public definitions: Record<string, unknown>) {}
}

describe("onCreateWebpackConfig (runWebpackCompat)", () => {
  afterEach(() => {
    hook.run = undefined
    resetStore()
  })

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
      provide: {},
    })
    expect(ssr).toEqual({
      alias: { "alias-build-html": "/build-html.js" },
      define: { "STAGE_build-html": '"build-html"' },
      provide: {},
    })
  })

  it("provides a ProvidePlugin's modules, and doesn't define its names", async () => {
    store.dispatch({
      type: "SET_SITE_FLATTENED_PLUGINS",
      payload: [{ name: "a-plugin", nodeAPIs: ["onCreateWebpackConfig"] }] as any,
    })
    // Helsinki's and freeCodeCamp's gatsby-node: `process` was defined as `process/browser`
    hook.run = ({ actions, plugins }) =>
      actions.setWebpackConfig({
        plugins: [
          new ProvidePlugin({ process: "process/browser", $: ["jquery"] }),
          plugins.provide({ Buffer: ["buffer", "Buffer"] }),
          new DefinePlugin({ VERSION: '"1"' }),
          plugins.define({ HELPER: '"2"' }),
          // (a path of properties: webpack's ProvidePlugin only)
          new ProvidePlugin({ deep: ["a", "b", "c"] }),
        ],
      })
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    expect(await runWebpackCompat("develop")).toEqual({
      alias: {},
      define: { VERSION: '"1"', HELPER: '"2"' },
      provide: {
        process: ["process/browser", "default"],
        $: ["jquery", "default"],
        Buffer: ["buffer", "Buffer"],
      },
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`ProvidePlugin definition of "deep"`))
    warn.mockRestore()
  })
  it("gives getConfig() the earlier plugins' settings, so replaceWebpackConfig keeps them", async () => {
    store.dispatch({
      type: "SET_SITE_FLATTENED_PLUGINS",
      payload: [{ name: "a-plugin", nodeAPIs: ["onCreateWebpackConfig"] }] as any,
    })
    hook.run = ({ actions, plugins, getConfig }) => {
      // gatsby-plugin-manifest, then gatsby-plugin-svgr-svgo (ebpf.io)
      actions.setWebpackConfig({
        resolve: { alias: { "@": "/src" } },
        plugins: [plugins.define({ __MANIFEST_PLUGIN_HAS_LOCALISATION__: "false" })],
      })
      const config = getConfig()
      expect(config.resolve.plugins).toEqual([])
      config.module.rules = [...config.module.rules, { test: /\.svg$/ }]
      actions.replaceWebpackConfig(config)
    }
    expect(await runWebpackCompat("develop")).toEqual({
      alias: { "@": "/src" },
      define: { __MANIFEST_PLUGIN_HAS_LOCALISATION__: "false" },
      provide: {},
    })
  })

  it("gives the rules of the `rules` helper Gatsby's `test`, which plugins look for", async () => {
    store.dispatch({
      type: "SET_SITE_FLATTENED_PLUGINS",
      payload: [{ name: "a-plugin", nodeAPIs: ["onCreateWebpackConfig"] }] as any,
    })
    let kept: unknown[] = []
    hook.run = ({ actions, getConfig, rules }) => {
      actions.setWebpackConfig({ module: { rules: [{ test: /\.svg$/ }, rules.images()] } })
      // as gatsby-plugin-react-svg does
      const images = rules.images()
      kept = getConfig().module.rules.filter(
        (rule: any) => rule.test.toString() !== images.test.toString(),
      )
    }
    await runWebpackCompat("build-javascript")
    expect(kept).toEqual([{ test: /\.svg$/ }])
  })
})
