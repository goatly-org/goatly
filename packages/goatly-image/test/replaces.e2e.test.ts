import fs from "node:fs"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { Server } from "node:https"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { hasNative } from "../src/node/native"

/**
 * npm plugins that require gatsby-plugin-sharp and gatsby-plugin-image, unchanged, with
 * @goatly/image in gatsby-config instead of those: goatly loads @goatly/image's modules for them
 * (its package.json's `goatly.replaces`). gatsby-remark-images has the real gatsby-plugin-sharp
 * installed next to it (its peer dependency), which it must not load. Skipped where the addon
 * isn't built.
 */

/** goatly's mock of Contentful's APIs (a plain .mjs module of its fixture, without types) */
const contentfulMock = "../../goatly/test/fixtures/contentful/mock-contentful.mjs"
const bin = path.resolve(import.meta.dirname, "../../goatly/bin/goatly.js")
const run = promisify(execFile)

async function build(site: string, env: Record<string, string> = {}) {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
  // (async: the Contentful mock answers in this process)
  const { stdout, stderr } = await run(process.execPath, [bin, "build"], {
    cwd: site,
    encoding: "utf8",
    env: { ...process.env, ...env },
  })
  return `${stdout}${stderr}`
}

const read = (site: string, p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

describe.skipIf(!hasNative())(
  "e2e: plugins that require the packages @goatly/image replaces",
  () => {
    describe("gatsby-remark-images", () => {
      const site = path.resolve(import.meta.dirname, "fixtures/remark")
      let output: string
      let html: string
      beforeAll(async () => {
        output = await build(site)
        html = read(site, "index.html")
      })

      it("processes the Markdown's images with @goatly/image", () => {
        // @goatly/image's file names (gatsby-plugin-sharp's have a 5-digit hash of the arguments)
        expect(html).toMatch(/srcset="\/static\/[0-9a-f]{32}\/[0-9a-f]{10}\/photo\.png 15w/)
        const files = [
          ...html.matchAll(/\/static\/[0-9a-f]{32}\/[0-9a-f]{10}\/(?:photo|logo)\.png/g),
        ]
        expect(files.length).toBeGreaterThan(4)
        for (const [file] of files)
          expect(fs.existsSync(path.join(site, "public", file))).toBe(true)
        expect(output).not.toMatch(/error/i)
      })

      it("tells transparent images from opaque ones (stats, for disableBgImageOnAlpha)", () => {
        const backgrounds = [
          ...html.matchAll(/class="gatsby-resp-image-background-image"\s+style="([^"]*)"/g),
        ].map((m) => m[1]!)
        expect(backgrounds).toHaveLength(2)
        // photo.png: opaque, with the blurred placeholder
        expect(backgrounds[0]).toContain("background-image: url('data:image/png;base64,")
        // logo.png: transparent, without it
        expect(backgrounds[1]).not.toContain("background-image")
      })
    })

    describe("gatsby-source-contentful", () => {
      const site = path.resolve(import.meta.dirname, "fixtures/contentful")
      let mock: { server: Server; host: string }
      let output: string
      beforeAll(async () => {
        const { CERT, startContentfulMock } = await import(contentfulMock)
        mock = await startContentfulMock()
        output = await build(site, { CONTENTFUL_HOST: mock.host, NODE_EXTRA_CA_CERTS: CERT })
      })
      afterAll(() => new Promise<void>((resolve) => mock.server.close(() => resolve())))

      it("finds gatsby-plugin-image in the plugins and builds gatsbyImageData with it", () => {
        expect(output).toContain("Contentful: 2 new entries")
        expect(output).not.toContain("gatsby-plugin-image is missing")
        expect(output).not.toMatch(/\bwarn\b|error/i)
        const html = read(site, "index.html")
        const image = `https://${mock.host}/goatlyspace/hero1/abc/hero.png`
        expect(html).toContain(`src="${image}?w=40&amp;h=20&amp;q=50&amp;fm=png"`)
        // the dominant color of the downloaded image (#663399), by gatsby-plugin-sharp's
        // getDominantColor
        expect(html).toMatch(/background-color:#6[0-9a-f]3[0-9a-f]9[0-9a-f]/)
      })

      it("resizes the asset with the RemoteFile resolvers", () => {
        const html = read(site, "index.html")
        const src = html.match(/<meta property="og:image" content="([^"?]+)\?/)?.[1]
        expect(src).toMatch(/^\/_gatsby\/image\/[0-9a-f]+\/[0-9a-f]+\/hero\.png$/)
        expect(fs.existsSync(path.join(site, "public", src!))).toBe(true)
      })
    })
  },
)
