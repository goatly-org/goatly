import { describe, expect, it } from "vitest"
import { AssetResolver, cssBundle, type Manifest } from "../src/node/build/assets"

const ENTRY = "../goatly/dist/runtime/client-entry.js"

/** Vite's manifest of a site with two pages, each with CSS of its own, CSS they share and global CSS */
const split: Manifest = {
  [ENTRY]: {
    file: "assets/app-1.js",
    name: "app",
    src: ENTRY,
    isEntry: true,
    dynamicImports: ["src/pages/about.tsx", "src/pages/index.tsx"],
    css: ["assets/app-1.css"],
  },
  "_shared-1.css": { file: "assets/shared-1.css", src: "_shared-1.css" },
  "src/pages/about.tsx": {
    file: "assets/about-1.js",
    name: "about",
    src: "src/pages/about.tsx",
    isDynamicEntry: true,
    imports: [ENTRY],
    css: ["assets/about-1.css", "assets/shared-1.css"],
  },
  "src/pages/index.tsx": {
    file: "assets/pages-1.js",
    name: "pages",
    src: "src/pages/index.tsx",
    isDynamicEntry: true,
    imports: [ENTRY],
    css: ["assets/pages-1.css", "assets/shared-1.css"],
  },
}

/** the same site built with `build.cssCodeSplit: false`: one stylesheet, which no chunk lists */
const single: Manifest = {
  [ENTRY]: { ...split[ENTRY]!, css: undefined },
  "src/pages/about.tsx": { ...split["src/pages/about.tsx"]!, css: undefined },
  "src/pages/index.tsx": { ...split["src/pages/index.tsx"]!, css: undefined },
  "style.css": { file: "assets/style-1.css", src: "style.css" },
}

const pages = new Map([
  ["component---src-pages-index-tsx", "/site/src/pages/index.tsx"],
  ["component---src-pages-about-tsx", "/site/src/pages/about.tsx"],
])

describe("AssetResolver", () => {
  it("gives a page the CSS of the client entry and of its component's chunks", () => {
    const assets = new AssetResolver(split, "/site", "/", true)
    expect(assets.forComponents(["/site/src/pages/index.tsx"])).toEqual({
      scripts: ["/assets/app-1.js"],
      modulePreloads: ["/assets/pages-1.js"],
      stylesheets: ["/assets/app-1.css", "/assets/pages-1.css", "/assets/shared-1.css"],
    })
    expect(assets.chunkMap(pages)).toEqual({
      "component---src-pages-index-tsx": [
        "/assets/pages-1.js",
        "/assets/pages-1.css",
        "/assets/shared-1.css",
      ],
      "component---src-pages-about-tsx": [
        "/assets/about-1.js",
        "/assets/about-1.css",
        "/assets/shared-1.css",
      ],
    })
  })

  it("gives gatsby-plugin-offline the files of the client entry and of the page components", () => {
    const assets = new AssetResolver(split, "/site", "/docs/", true)
    const appShell = "/site/.cache/caches/gatsby-plugin-offline/app-shell.js"
    const shellManifest: Manifest = {
      ...split,
      ".cache/caches/gatsby-plugin-offline/app-shell.js": {
        file: "assets/app-shell-1.js",
        src: ".cache/caches/gatsby-plugin-offline/app-shell.js",
        isDynamicEntry: true,
        imports: [ENTRY],
      },
    }
    // (relative to public/, without the path prefix; the entry's CSS only under `app`)
    expect(assets.webpackStats(pages).assetsByChunkName).toEqual({
      app: ["assets/app-1.js", "assets/app-1.css"],
      "webpack-runtime": [],
      "component---src-pages-index-tsx": [
        "assets/pages-1.js",
        "assets/pages-1.css",
        "assets/shared-1.css",
      ],
      "component---src-pages-about-tsx": [
        "assets/about-1.js",
        "assets/about-1.css",
        "assets/shared-1.css",
      ],
    })
    // the app shell's files also under the name the plugin looks them up by
    const stats = new AssetResolver(shellManifest, "/site", "/", true).webpackStats(
      new Map([["component---cache-caches-gatsby-plugin-offline-app-shell-js", appShell]]),
    ).assetsByChunkName
    expect(stats["component---cache-caches-gatsby-plugin-offline-app-shell-js"]).toEqual([
      "assets/app-shell-1.js",
    ])
    expect(stats["component---node-modules-gatsby-plugin-offline-app-shell-js"]).toEqual([
      "assets/app-shell-1.js",
    ])
  })

  it("links the one stylesheet of a build without CSS code splitting on every page", () => {
    expect(cssBundle(single)).toBe("assets/style-1.css")
    const assets = new AssetResolver(single, "/site", "/docs/", false)
    for (const component of ["/site/src/pages/index.tsx", "/site/src/pages/about.tsx"])
      expect(assets.forComponents([component]).stylesheets).toEqual(["/docs/assets/style-1.css"])
    // also a page whose component has no chunk of its own
    expect(assets.forComponents([]).stylesheets).toEqual(["/docs/assets/style-1.css"])
    // (every page has it already: nothing to prefetch)
    expect(assets.chunkMap(pages)).toEqual({
      "component---src-pages-index-tsx": ["/docs/assets/pages-1.js"],
      "component---src-pages-about-tsx": ["/docs/assets/about-1.js"],
    })
  })

  it("takes a style.css in the manifest of a build with code splitting for a file of the site", () => {
    expect(cssBundle(split)).toBeUndefined()
    // e.g. `new URL("./style.css", import.meta.url)` at the site's root
    const withAsset: Manifest = {
      ...split,
      [ENTRY]: { ...split[ENTRY]!, assets: ["assets/style-1.css"] },
      "style.css": single["style.css"]!,
    }
    expect(cssBundle(withAsset)).toBeUndefined()
    expect(
      new AssetResolver(withAsset, "/site", "/", true).forComponents(["/site/src/pages/index.tsx"])
        .stylesheets,
    ).toEqual(["/assets/app-1.css", "/assets/pages-1.css", "/assets/shared-1.css"])
    // not the bundle either: another file under that key, or a site without CSS
    expect(
      cssBundle({ ...single, "style.css": { file: "assets/style-1.js", src: "style.css" } }),
    ).toBeUndefined()
    const { "style.css": _, ...noCss } = single
    expect(cssBundle(noCss)).toBeUndefined()
  })

  it("leaves a style.css that the site imports on demand to a build with code splitting", () => {
    // a root style.css that the site only imports on demand (`import("./style.css")`), and no
    // other CSS: no chunk lists any CSS, and the manifest is that of a build without code
    // splitting. The setting of the client build tells them apart
    for (const component of ["/site/src/pages/index.tsx", "/site/src/pages/about.tsx"]) {
      const stylesheets = (cssCodeSplit: boolean) =>
        new AssetResolver(single, "/site", "/", cssCodeSplit).forComponents([component]).stylesheets
      expect(stylesheets(true)).toEqual([])
      expect(stylesheets(false)).toEqual(["/assets/style-1.css"])
    }
    // (the client loads it when it is imported: prefetched with the page's chunks or not at all)
    expect(new AssetResolver(single, "/site", "/", true).chunkMap(pages)).toEqual({
      "component---src-pages-index-tsx": ["/assets/pages-1.js"],
      "component---src-pages-about-tsx": ["/assets/about-1.js"],
    })
  })

  it("takes a style.css that a chunk refers to by URL for a file of the site", () => {
    // a site that bundles no CSS (CSS-in-JS), built without code splitting: Vite writes no
    // stylesheet of its own, and the chunk that refers to the site's file lists it as its asset
    const byUrl: Manifest = {
      ...single,
      "src/pages/about.tsx": {
        ...single["src/pages/about.tsx"]!,
        assets: ["assets/logo-1.svg", "assets/style-1.css"],
      },
    }
    expect(cssBundle(byUrl)).toBeUndefined()
    const assets = new AssetResolver(byUrl, "/site", "/", false)
    for (const component of ["/site/src/pages/index.tsx", "/site/src/pages/about.tsx"])
      expect(assets.forComponents([component]).stylesheets).toEqual([])
    // other assets of chunks don't matter: the stylesheet is Vite's
    const otherAssets: Manifest = {
      ...single,
      [ENTRY]: { ...single[ENTRY]!, assets: ["assets/logo-1.svg", "assets/print-1.css"] },
    }
    expect(cssBundle(otherAssets)).toBe("assets/style-1.css")
  })
})
