import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { beforeAll, describe, expect, it } from "vitest"

/**
 * The gatsby-remark plugins that gatsby-plugin-mdx sites use most, in `gatsbyRemarkPlugins`
 * (test/fixtures/remark-plugins): gatsby-remark-images, -autolink-headers, -prismjs,
 * -copy-linked-files and -smartypants. gatsby-remark-images needs the file's Mdx node, which the
 * bundler's process doesn't have: the files are compiled in onPreBuild.
 */

const site = path.resolve(import.meta.dirname, "fixtures/remark-plugins")
const bin = path.resolve(import.meta.dirname, "../../goatly/bin/goatly.js")

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const article = () => {
  const html = read("hello/index.html").replace(/\r?\n/g, " ")
  return html.slice(html.indexOf("<article>"), html.indexOf("</article>"))
}

describe("e2e: @goatly/mdx with gatsby-remark plugins", () => {
  beforeAll(() => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build"], { cwd: site, stdio: "pipe" })
  })

  it("processes images (gatsby-remark-images)", () => {
    const body = article()
    expect(body).toContain('class="gatsby-resp-image-wrapper"')
    const srcset = body.match(/class="gatsby-resp-image-image"[\s\S]*?srcset="([^"]+)"/)![1]!
    const files = srcset.split(",").map((s) => s.trim().split(" ")[0]!)
    expect(files).toHaveLength(3)
    for (const file of files) {
      expect(file).toMatch(/^\/static\/[0-9a-f]{32}\/[0-9a-f]{5}\/salty-egg\.png$/)
      expect(fs.existsSync(path.join(site, "public", file))).toBe(true)
    }
    // (an image alone in its paragraph is not wrapped in a <p>)
    expect(body).not.toMatch(/<p>\s*<span>\s*<span\s+class="gatsby-resp-image-wrapper"/)
  })

  it("adds anchors to headings (gatsby-remark-autolink-headers), also in `headings`", () => {
    expect(article()).toContain(
      '<h2 id="a-heading-with-anchors" style="position:relative"><a href="#a-heading-with-anchors" aria-label="a heading with anchors permalink" class="anchor before">',
    )
    expect(read("hello/index.html")).toContain(
      '<ol class="headings"><li>a-heading-with-anchors</li></ol>',
    )
  })

  it("highlights code blocks (gatsby-remark-prismjs)", () => {
    const body = article()
    expect(body).toContain('<div class="gatsby-highlight" data-language="js">')
    expect(body).toContain('<span class="token keyword">const</span>')
  })

  it("copies linked files (gatsby-remark-copy-linked-files)", () => {
    const href = article().match(/<a href="([^"]+notes\.pdf)">/)![1]!
    expect(href).toMatch(/^\/[0-9a-f]{32}\/notes\.pdf$/)
    expect(read(href)).toContain("%PDF-1.4")
  })

  it("typesets quotes and dashes (gatsby-remark-smartypants)", () => {
    expect(article()).toContain("“How exciting!” — it’s the best.")
  })
})
