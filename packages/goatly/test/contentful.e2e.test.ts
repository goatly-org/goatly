import fs from "node:fs"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { Server } from "node:https"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
// @ts-expect-error: a plain .mjs module of the fixture, without types
import { CERT, startContentfulMock } from "./fixtures/contentful/mock-contentful.mjs"

/**
 * gatsby-source-contentful from npm, unchanged, as the Contentful starters use it
 * (contentful/starter-gatsby-blog, ryanwiemer/gatsby-starter-gcn), against a mock of Contentful's
 * Content Delivery and Images APIs (test/fixtures/contentful/mock-contentful.mjs): entries with a
 * rich text body, an asset with `gatsbyImageData` (Images API urls, a dominant color placeholder
 * that the plugin computes from the downloaded image) and `resize` (the RemoteFile interface of
 * gatsby-plugin-utils, an image job), and the sync token of a cached build, which only fetches what
 * changed (here: a deleted entry).
 */

const site = path.resolve(import.meta.dirname, "fixtures/contentful")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const run = promisify(execFile)

const env = () => ({ ...process.env, CONTENTFUL_HOST: mock.host, NODE_EXTRA_CA_CERTS: CERT })
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const exists = (p: string) => fs.existsSync(path.join(site, "public", p))
/** width and height of a PNG (its IHDR chunk) */
const pngSize = (file: string) => {
  const buf = fs.readFileSync(path.join(site, "public", file))
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)]
}

let mock: {
  server: Server
  host: string
  requests: string[]
  deleteEntry(id: string): void
}

/** (async: the mock answers in this process) */
async function build() {
  const { stdout } = await run(process.execPath, [bin, "build"], {
    cwd: site,
    encoding: "utf8",
    env: env(),
  })
  return stdout
}

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

describe("e2e: gatsby-source-contentful", () => {
  let output: string
  beforeAll(async () => {
    mock = await startContentfulMock()
    clean()
    output = await build()
  })
  afterAll(() => new Promise<void>((resolve) => mock.server.close(() => resolve())))

  it("sources the space and renders its entries, with images and rich text", () => {
    expect(output).toContain("Contentful: 2 new entries")
    const index = read("index.html")
    expect(index).toContain('<a href="/blog/hello-contentful/">Hello from Contentful</a>')
    expect(index).toContain("Second Contentful post")
    // gatsbyImageData: Images API urls, and a dominant color placeholder computed from the
    // downloaded image (#663399)
    const image = `https://${mock.host}/goatlyspace/hero1/abc/hero.png`
    expect(index).toContain(`src="${image}?w=40&amp;h=20&amp;q=50&amp;fm=png"`)
    const post = read("blog/hello-contentful/index.html")
    expect(post).toMatch(
      /data-placeholder-image="" style="[^"]*background-color:#6[0-9a-f]3[0-9a-f]9[0-9a-f]/,
    )
    expect(post).toContain(
      '<div class="body"><p>Rich text paragraph one.</p><p>And a second paragraph.</p></div>',
    )
  })

  it("resizes the asset with the RemoteFile resolvers (an image job)", () => {
    const html = read("blog/hello-contentful/index.html")
    const src = html.match(/<meta property="og:image" content="([^"?]+)\?/)?.[1]
    expect(src).toMatch(/^\/_gatsby\/image\/[0-9a-f]+\/[0-9a-f]+\/hero\.png$/)
    expect(pngSize(src!)).toEqual([1200, 630])
  })

  describe("a cached build", () => {
    beforeAll(async () => {
      mock.requests.length = 0
      mock.deleteEntry("post2")
      output = await build()
    })

    it("syncs only what changed, with its sync token, and removes the deleted entry", () => {
      const syncs = mock.requests.filter((r) => r.includes("/sync?"))
      expect(syncs).toHaveLength(1)
      expect(syncs[0]).toContain("sync_token=v0")
      expect(output).toContain("Contentful: 1 deleted entries")
      expect(exists("blog/second-post/index.html")).toBe(false)
      const html = read("index.html")
      expect(html).not.toContain("Second Contentful post")
      expect(html).toContain('<a href="/blog/hello-contentful/">Hello from Contentful</a>')
      expect(read("blog/hello-contentful/index.html")).not.toContain('id="next"')
    })
  })
})
