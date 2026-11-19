import { describe, expect, it } from "vitest"
import { freshState } from "./helpers"
import {
  createSiteSourceFilter,
  dependencyPattern,
  pluginPackageDirs,
  pluginPackageNames,
} from "../src/node/vite/site-sources"

/** Plugin packages get the site's transforms (like Gatsby compiles packages that use gatsby) */
describe("site sources", () => {
  const dirs = [
    "/s/node_modules/gatsby-theme-i18n-react-i18next/",
    "/s/node_modules/.pnpm/@x+p@1.0.0/node_modules/@x/p/",
    "/s/node_modules/a.b/",
  ]
  const cases: Array<[string, boolean]> = [
    ["/s/src/pages/index.js", true],
    ["/s/plugins/local/gatsby-browser.js", true],
    ["/s/node_modules/gatsby-theme-i18n-react-i18next/src/wrap-page-element.js", true],
    ["/s/node_modules/.pnpm/@x+p@1.0.0/node_modules/@x/p/src/a.tsx", true],
    ["/s/node_modules/a.b/index.js", true],
    // other packages, packages that only share a name prefix, and the plugins' own dependencies
    ["/s/node_modules/react/index.js", false],
    ["/s/node_modules/gatsby-theme-i18n-react-i18next-x/index.js", false],
    ["/s/node_modules/aXb/index.js", false],
    ["/s/node_modules/gatsby-theme-i18n-react-i18next/node_modules/dep/index.js", false],
    ["/s/node_modules/.pnpm/@x+p@1.0.0/node_modules/@x/p/node_modules/d/index.js", false],
  ]

  it("treats the site and its plugin packages as site sources, other packages as dependencies", () => {
    const isSiteSource = createSiteSourceFilter(dirs)
    const dependency = dependencyPattern(dirs)
    for (const [id, expected] of cases) {
      expect(isSiteSource(id), id).toBe(expected)
      expect(dependency.test(id), id).toBe(!expected)
    }
    expect(dependencyPattern([]).test("/s/node_modules/a/index.js")).toBe(true)
    expect(dependencyPattern([]).test("/s/src/a.js")).toBe(false)
  })

  it("collects the packages of the plugins installed in node_modules", () => {
    freshState([
      { name: "a", resolve: "/s/node_modules/a" },
      { name: "a-sub", resolve: "/s/node_modules/a/" },
      { name: "local", resolve: "/s/plugins/local" },
      { name: "gatsby-plugin-page-creator", resolve: "gatsby-plugin-page-creator" },
    ])
    expect(pluginPackageDirs()).toEqual(["/s/node_modules/a/"])
    expect(pluginPackageNames()).toEqual(["a", "a-sub"])
  })
})
