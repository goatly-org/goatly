import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { beforeAll, describe, expect, it } from "vitest"

const site = path.resolve(import.meta.dirname, "../../../examples/blog")
const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

describe("e2e: building the example blog with real Gatsby plugins", () => {
  beforeAll(() => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1" },
    })
  })

  it("renders pages from gatsby-source-filesystem + gatsby-transformer-remark data", () => {
    const html = read("blog/hello-world/index.html")
    expect(html).toContain("<h1>Hello World</h1>")
    expect(html).toContain("<strong>first post</strong>")
    expect(html).toContain("January 15, 2024")
  })

  it("puts Head export output and <html lang> into the document", () => {
    const html = read("about/index.html")
    expect(html).toMatch(/<html lang="en">/)
    const head = html.slice(0, html.indexOf("</head>"))
    // (marked as elements of the Head export, like Gatsby 5)
    expect(head).toContain('<title data-gatsby-head="true">About | little-gatsby blog</title>')
    expect(head).toContain(
      `<meta name="description" content="About page at /about/" data-gatsby-head="true"/>`,
    )
    expect(html.slice(html.indexOf("</head>"))).not.toMatch(/<title[\s>]/)
  })

  it("writes Gatsby compatible page-data with static query hashes", () => {
    const pageData = JSON.parse(read("page-data/blog/hello-world/page-data.json"))
    expect(pageData.componentChunkName).toBe("component---src-templates-blog-post-tsx")
    expect(pageData.path).toBe("/blog/hello-world/")
    expect(pageData.result.data.markdownRemark.frontmatter.title).toBe("Hello World")
    expect(pageData.result.pageContext.id).toBeTruthy()
    expect(pageData.staticQueryHashes.length).toBeGreaterThan(0)
    for (const hash of pageData.staticQueryHashes)
      expect(fs.existsSync(path.join(site, "public/page-data/sq/d", `${hash}.json`))).toBe(true)
  })

  it("creates pages for src/pages, client-only routes and 404 variants", () => {
    for (const p of [
      "index.html",
      "about/index.html",
      "app/[...]/index.html",
      "404.html",
      "404/index.html",
    ]) {
      expect(fs.existsSync(path.join(site, "public", p))).toBe(true)
    }
    expect(JSON.parse(read("page-data/app/[...]/page-data.json")).matchPath).toBe("/app/*")
  })

  it("runs onPostBuild of npm plugins (gatsby-plugin-sitemap) and copies static/", () => {
    expect(read("sitemap-0.xml")).toContain("https://example.com/blog/hello-world/")
    expect(fs.existsSync(path.join(site, "public/favicon.svg"))).toBe(true)
  })

  it("emits modulepreload hints and module scripts", () => {
    const html = read("index.html")
    expect(html).toMatch(/<link rel="modulepreload" href="\/assets\/[^"]+\.js"/)
    expect(html).toMatch(/<script type="module" src="\/assets\/app-[^"]+\.js"/)
    expect(html).toContain('window.pagePath="/"')
  })
})
