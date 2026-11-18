import { describe, expect, it } from "vitest"
import { isSourceFile, nonSourceNodeModulesRe } from "../src/node/vite/source-files"

const pluginDirs = [
  "/site/node_modules/gatsby-plugin-ts",
  "/site/node_modules/@scope/gatsby-plugin-x",
]

const cases: [string, boolean][] = [
  ["/site/src/pages/index.tsx", true],
  ["/workspace/packages/ui/button.tsx", true], // linked workspace package
  ["/site/node_modules/gatsby-theme-blog/src/post.tsx", true],
  ["/site/node_modules/gatsby-plugin-ts/gatsby-browser.ts", true],
  ["/site/node_modules/gatsby-plugin-ts/templates/demo.tsx", true],
  ["/site/node_modules/@scope/gatsby-plugin-x/gatsby-ssr.tsx", true],
  // not compiled: other packages, a plugin's own dependencies, a dir that only starts like a plugin's
  ["/site/node_modules/some-lib/index.ts", false],
  ["/site/node_modules/gatsby-plugin-ts/node_modules/dep/index.ts", false],
  ["/site/node_modules/gatsby-plugin-ts-other/gatsby-browser.ts", false],
  ["/site/node_modules/gatsby-theme-blog/node_modules/dep/index.ts", false],
]

describe("files compiled like the site's sources", () => {
  it.each(cases)("%s: %s", (file, compiled) => {
    expect(isSourceFile(file, pluginDirs)).toBe(compiled)
    // Vite's oxc.exclude pattern agrees
    expect(nonSourceNodeModulesRe(pluginDirs).test(file)).toBe(!compiled)
  })

  it("compiles only themes in node_modules without npm plugins", () => {
    expect(isSourceFile("/site/node_modules/gatsby-plugin-ts/gatsby-browser.ts", [])).toBe(false)
    expect(nonSourceNodeModulesRe([]).test("/site/node_modules/gatsby-theme-a/x.ts")).toBe(false)
    expect(nonSourceNodeModulesRe([]).test("/site/node_modules/a/x.ts")).toBe(true)
  })
})
