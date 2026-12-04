import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  emotionPlugin,
  findEmotionBabelOptions,
  siteJsxOptions,
  transformEmotionStyled,
} from "../src/node/vite/emotion"
import { hasClassicJsxPragma, jsxPragmaPlugin } from "../src/node/vite/jsx-pragma"
import { pluginShadowingPlugin } from "../src/node/vite/plugin-shadowing"
import { store } from "../src/node/redux"
import { slash } from "../src/node/utils/paths"
import { freshState } from "./helpers"
import { removeSite } from "./e2e-helpers"

const root = "/site"
const styled = (code: string, label = false, labelFormat = "[local]") =>
  transformEmotionStyled(code, "/site/src/components/layout.js", { root, label, labelFormat })?.code

describe("emotion (@emotion/babel-plugin replacement)", () => {
  it("finds gatsby-plugin-emotion's Babel plugin or preset, merged per stage", () => {
    freshState()
    expect(findEmotionBabelOptions("build-html")).toBeNull()
    store.dispatch({
      type: "SET_BABEL_PLUGIN",
      payload: {
        name: "/x/node_modules/@emotion/babel-plugin/dist/emotion-babel-plugin.cjs.js",
        stage: "build-html",
        options: { autoLabel: "dev-only", sourceMap: false },
      },
    })
    expect(findEmotionBabelOptions("build-html")).toEqual({
      autoLabel: "dev-only",
      sourceMap: false,
    })
    // another stage's registration applies
    expect(findEmotionBabelOptions("develop")).toEqual({ autoLabel: "dev-only", sourceMap: false })
    freshState()
    store.dispatch({
      type: "SET_BABEL_PRESET",
      payload: {
        name: "C:\\x\\node_modules\\@emotion\\babel-preset-css-prop\\dist\\index.js",
        stage: "develop",
        options: { autoLabel: "always" },
      },
    })
    expect(findEmotionBabelOptions("develop")).toEqual({ autoLabel: "always" })
    // other packages of the scope don't count
    freshState()
    store.dispatch({
      type: "SET_BABEL_PLUGIN",
      payload: { name: "@emotion/babel-plugin-jsx-pragmatic", stage: "develop", options: {} },
    })
    expect(findEmotionBabelOptions("develop")).toBeNull()
  })

  it("makes @emotion/react the JSX import source, unless the site sets one", () => {
    expect(siteJsxOptions({ jsxRuntime: "automatic" }, null)).toEqual({
      jsxRuntime: "automatic",
      jsxImportSource: undefined,
    })
    expect(siteJsxOptions({ jsxRuntime: "classic" }, null)).toEqual({ jsxRuntime: "classic" })
    for (const jsxRuntime of ["automatic", "classic"] as const)
      expect(siteJsxOptions({ jsxRuntime }, {})).toEqual({
        jsxRuntime: "automatic",
        jsxImportSource: "@emotion/react",
      })
    expect(siteJsxOptions({ jsxRuntime: "automatic", jsxImportSource: "theme-ui" }, {})).toEqual({
      jsxRuntime: "automatic",
      jsxImportSource: "theme-ui",
    })
    // the classic runtime ignores jsxImportSource: emotion's preset compiled every element
    expect(siteJsxOptions({ jsxRuntime: "classic", jsxImportSource: "theme-ui" }, {})).toEqual({
      jsxRuntime: "automatic",
      jsxImportSource: "@emotion/react",
    })
  })

  it("gives nested styled components, and those of other import forms, their targets", () => {
    const nested = styled(
      `import styled from "@emotion/styled"\nconst Outer = styled(styled.div\`a\`)\`b\``,
    )!
    expect(nested).toMatch(
      /styled\(styled\("div", \{ target: "e[0-9a-z]+" \}\)`a`, \{ target: "e[0-9a-z]+" \}\)`b`/,
    )
    for (const source of [
      `import styled from "@emotion/styled/macro"`,
      `import { default as styled } from "@emotion/styled"`,
    ])
      expect(styled(`${source}\nconst A = styled.div\`\``)).toMatch(/styled\("div", \{ target:/)
    // a spread: left as it is
    expect(
      styled(`import styled from "@emotion/styled"\nconst A = styled(B, ...rest)\`\``),
    ).toBeUndefined()
  })

  it("follows autoLabel, also in emotion 10's boolean form", () => {
    freshState()
    const code = `import styled from "@emotion/styled"\nconst Title = styled.h1\`\``
    const run = (autoLabel: unknown, isBuild: boolean) =>
      (emotionPlugin({ autoLabel }, isBuild) as any).transform.handler(code, "/site/src/a.js")
        ?.code as string
    expect(run(undefined, false)).toContain(`label: "Title"`)
    expect(run(undefined, true)).not.toContain("label:")
    expect(run(true, true)).toContain(`label: "Title"`)
    expect(run("always", true)).toContain(`label: "Title"`)
    expect(run(false, false)).not.toContain("label:")
    expect(run("never", false)).not.toContain("label:")
  })

  it("gives styled components a stable target class", () => {
    const code = [
      `import styled from "@emotion/styled"`,
      "const Title = styled.h1`color: red;`",
      "const Card = styled(Box)({ padding: 4 })",
      `const Link = styled(A, { shouldForwardProp: (p) => p !== "x" })\`color: blue;\``,
      "const Wrapper = styled.div`${Card} { margin: 0; }`",
    ].join("\n")
    const out = styled(code)!
    const targets = [...out.matchAll(/target: "(e[0-9a-f]{6}[0-9a-z]+)"/g)].map((m) => m[1])
    expect(targets).toHaveLength(4)
    expect(new Set(targets).size).toBe(4)
    expect(out).toContain(`styled("h1", { target: "${targets[0]}" })\`color: red;\``)
    expect(out).toContain(`styled(Box, { target: "${targets[1]}" })({ padding: 4 })`)
    expect(out).toContain(
      `styled(A, { target: "${targets[2]}", ...({ shouldForwardProp: (p) => p !== "x" }) })`,
    )
    // the same file gives the same targets every time (browser and SSR bundles)
    expect(styled(code)).toBe(out)
    // another file, other targets
    const other = transformEmotionStyled(code, "/site/src/other.js", {
      root,
      label: false,
      labelFormat: "",
    })!.code
    expect(other).not.toContain(targets[0])
  })

  it("adds labels from the variable names, per labelFormat", () => {
    const code = `import s from "@emotion/styled"\nexport const Title = s.h1({})\nfoo(s.p({}))`
    expect(styled(code, true)).toContain(`s("h1", { target: "e`)
    expect(styled(code, true)).toMatch(/label: "Title" \}\)\(\{\}\)/)
    // no variable, no label
    expect(styled(code, true)).toMatch(/s\("p", \{ target: "e[0-9a-z]+" \}\)/)
    expect(styled(code, true, "[dirname]--[filename]--[local]")).toContain(
      `label: "components--layout--Title"`,
    )
    // the parts are cleaned, not the format
    const dotted = transformEmotionStyled(code, "/site/src/my.comp..x/index.js", {
      root,
      label: true,
      labelFormat: "[filename]__[local]",
    })!.code
    // (each character on its own, like @emotion/babel-plugin)
    expect(dotted).toContain(`label: "my-comp--x__Title"`)
    // an empty format is the variable name, placeholders in any case
    expect(styled(code, true, "")).toMatch(/label: "Title" \}\)\(\{\}\)/)
    expect(styled(code, true, "[FileName]-[LOCAL]")).toContain(`label: "layout-Title"`)
  })

  it("leaves files without emotion's styled alone", () => {
    expect(
      styled(`import styled from "styled-components"\nconst A = styled.div\`\``),
    ).toBeUndefined()
    expect(styled(`import { css } from "@emotion/react"\nconst a = css\`\``)).toBeUndefined()
    expect(styled(`import styled from "@emotion/styled"\nexport default styled`)).toBeUndefined()
  })
})

describe("classic @jsx pragma", () => {
  it("detects a @jsx pragma without @jsxRuntime", () => {
    expect(hasClassicJsxPragma(`/** @jsx jsx */\nimport { jsx } from "theme-ui"`)).toBe(true)
    expect(hasClassicJsxPragma(`// @jsx h\n`)).toBe(true)
    expect(hasClassicJsxPragma(`/** @jsxRuntime classic */\n/** @jsx jsx */`)).toBe(false)
    expect(hasClassicJsxPragma(`/** @jsxImportSource theme-ui */`)).toBe(false)
    expect(hasClassicJsxPragma(`/* a */ const s = "@jsx jsx"`)).toBe(false)
    expect(hasClassicJsxPragma(`const doc = "// @jsx h is a pragma"`)).toBe(false)
    expect(hasClassicJsxPragma("const t = `/** @jsx h */`")).toBe(false)
  })

  it("makes such files use the classic runtime", async () => {
    freshState()
    const plugin: any = jsxPragmaPlugin()
    const run = (code: string, id: string) => plugin.transform.handler.call({}, code, id)
    const out = await run(`/** @jsx jsx */\nimport { jsx } from "theme-ui"`, "/site/src/a.js")
    expect(out.code).toBe(
      `/** @jsxRuntime classic */\n/** @jsx jsx */\nimport { jsx } from "theme-ui"`,
    )
    expect(out.map).toBeTruthy()
    // a hashbang stays the first line
    const bang = await run(`#!/usr/bin/env node\n/** @jsx jsx */\nexport {}`, "/site/src/b.js")
    expect(bang.code).toBe(
      `#!/usr/bin/env node\n\n/** @jsxRuntime classic */\n/** @jsx jsx */\nexport {}`,
    )
    // not in dependencies
    expect(await run(`/** @jsx jsx */`, "/site/node_modules/theme-ui/dist/index.js")).toBeNull()
  })
})

describe("component shadowing of plugins", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-shadow-"))
  afterAll(() => removeSite(tmp))
  const site = path.join(tmp, "site")
  const pluginDir = path.join(site, "node_modules", "gatsby-plugin-theme-ui")
  const write = (file: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "export default {}\n")
  }
  write(path.join(pluginDir, "src/index.js"))
  write(path.join(pluginDir, "src/components.js"))
  write(path.join(pluginDir, "src/provider.js"))
  write(path.join(site, "src/gatsby-plugin-theme-ui/index.ts"))
  write(path.join(site, "src/gatsby-theme-blog/index.js"))
  const real = (p: string) => slash(fs.realpathSync(p))

  function setup(isTheme = false) {
    freshState([
      { name: "gatsby-plugin-theme-ui", resolve: pluginDir, isTheme },
      { name: "gatsby-theme-blog", resolve: path.join(site, "nowhere") },
    ])
    return pluginShadowingPlugin(site) as any
  }
  /** resolves like Vite: relative to the importer, with .js */
  const ctx = {
    async resolve(source: string, importer: string) {
      if (source.startsWith("."))
        return { id: slash(path.resolve(path.dirname(importer), `${source}.js`)) }
      if (source.startsWith("gatsby-plugin-theme-ui/"))
        return { id: `${real(pluginDir)}/${source.slice("gatsby-plugin-theme-ui/".length)}.js` }
      return null
    },
  }

  it("resolves the plugin's src files to the site's src/<plugin name>/ files", async () => {
    const plugin = setup()
    const provider = `${real(pluginDir)}/src/provider.js`
    const shadow = `${real(path.join(site, "src/gatsby-plugin-theme-ui"))}/index.ts`
    expect(await plugin.resolveId.call(ctx, "./index", provider, {})).toBe(shadow)
    // not shadowed
    expect(await plugin.resolveId.call(ctx, "./components", provider, {})).toBeNull()
    // imports of the plugin's package from elsewhere
    expect(
      await plugin.resolveId.call(ctx, "gatsby-plugin-theme-ui/src/index", "/elsewhere/a.js", {}),
    ).toBe(shadow)
    // the shadowing file extends the original
    expect(
      await plugin.resolveId.call(ctx, "gatsby-plugin-theme-ui/src/index", shadow, {}),
    ).toBeNull()
    // unrelated imports are not resolved twice
    expect(await plugin.resolveId.call({}, "react", "/site/src/pages/index.js", {})).toBeNull()
  })

  it("is off without shadowing directories, and for themes", () => {
    expect(setup(true)).toBeNull()
    freshState([{ name: "gatsby-plugin-other", resolve: pluginDir }])
    expect(pluginShadowingPlugin(site)).toBeNull()
  })
})
