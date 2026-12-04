import fs from "node:fs"
import path from "node:path"
import { execFile, spawn, type ChildProcess } from "node:child_process"
import { promisify } from "node:util"
import type { Server } from "node:https"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { stopProcess, waitForOutput } from "./e2e-helpers"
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
const PORT = 9386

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

  it("sources the space with the sync API", () => {
    expect(output).toContain("Contentful: 2 new entries")
    expect(output).toContain("Contentful: 1 new assets")
    expect(mock.requests.some((r) => /\/sync\?.*initial=true/.test(r))).toBe(true)
  })

  it("renders the entries, with Images API urls in gatsbyImageData", () => {
    const html = read("index.html")
    expect(html).toContain("<h1>Contentful fixture</h1>")
    // (publishDate DESC)
    expect(html.indexOf("Second Contentful post")).toBeLessThan(
      html.indexOf("Hello from Contentful"),
    )
    expect(html).toContain('<a href="/blog/hello-contentful/">Hello from Contentful</a>')
    expect(html).toContain("<p>The first post, sourced from a mock space.</p>")
    expect(html).toContain("<time>March 1st, 2024</time>")
    const image = `https://${mock.host}/goatlyspace/hero1/abc/hero.png`
    expect(html).toContain(`src="${image}?w=40&amp;h=20&amp;q=50&amp;fm=png"`)
    expect(html).toContain(`${image}?w=80&amp;h=40&amp;q=50&amp;fm=webp 80w`)
    expect(html).toContain('alt="A purple hero"')
  })

  it("renders a page per entry from createPages, with the rich text body", () => {
    const html = read("blog/hello-contentful/index.html")
    expect(html).toContain("<h1>Hello from Contentful</h1>")
    expect(html).toContain(
      '<div class="body"><p>Rich text paragraph one.</p><p>And a second paragraph.</p></div>',
    )
    expect(html).toContain('<a id="next" href="/blog/second-post/">Next</a>')
    expect(read("blog/second-post/index.html")).toContain("<p>Only one paragraph here.</p>")
  })

  it("computes the dominant color placeholder from the downloaded image", () => {
    const html = read("blog/hello-contentful/index.html")
    // (the image is #663399, sharp's dominant color is close to it)
    expect(html).toMatch(
      /data-placeholder-image="" style="[^"]*background-color:#6[0-9a-f]3[0-9a-f]9[0-9a-f]/,
    )
    expect(mock.requests.some((r) => r.startsWith("/goatlyspace/hero1/abc/hero.png?"))).toBe(true)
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

    it("only syncs what changed since the last build, with its sync token", () => {
      const syncs = mock.requests.filter((r) => r.includes("/sync?"))
      expect(syncs).toHaveLength(1)
      expect(syncs[0]).toContain("sync_token=v0")
      expect(output).toContain("Contentful: Sync changed items")
      expect(output).toContain("Contentful: 0 new entries")
      expect(output).toContain("Contentful: 1 deleted entries")
    })

    it("removes the deleted entry, and keeps the others", () => {
      expect(exists("blog/second-post/index.html")).toBe(false)
      const html = read("index.html")
      expect(html).not.toContain("Second Contentful post")
      expect(html).toContain('<a href="/blog/hello-contentful/">Hello from Contentful</a>')
      expect(read("blog/hello-contentful/index.html")).not.toContain('id="next"')
    })
  })

  describe("develop", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
        cwd: site,
        stdio: "pipe",
        env: env(),
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("serves the resized asset from the image route of its onCreateDevServer", async () => {
      const res = await fetch(
        `http://localhost:${PORT}/page-data/blog/hello-contentful/page-data.json`,
      )
      const post = (await res.json()).result.data.contentfulBlogPost
      expect(post.title).toBe("Hello from Contentful")
      const src: string = post.heroImage.resize.src
      expect(src).toMatch(/^\/_gatsby\/image\//)
      const image = await fetch(`http://localhost:${PORT}${src}`)
      // (its content-type header is wrong: gatsby-plugin-utils looks up a mime type for the file
      // extension with a function that does the opposite)
      expect(image.status).toBe(200)
      const buf = Buffer.from(await image.arrayBuffer())
      expect([buf.readUInt32BE(16), buf.readUInt32BE(20)]).toEqual([1200, 630])
    })
  })
})
