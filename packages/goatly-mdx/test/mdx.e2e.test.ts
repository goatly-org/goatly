import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  newPage,
  stopProcess,
  waitForOutput,
  freePort,
} from "../../goatly/test/e2e-helpers"

/**
 * @goatly/mdx, installed as gatsby-plugin-mdx (`"gatsby-plugin-mdx": "npm:@goatly/mdx"`): the
 * fixture (test/fixtures/mdx-blog) is a small MDX blog like LekoArts' minimal-blog, whose
 * gatsby-config lists "gatsby-plugin-mdx" with a remark plugin in `mdxOptions` (remark-gfm), a
 * local gatsby-remark plugin in `gatsbyRemarkPlugins` (which needs the file's Mdx node) and `.md`
 * in `extensions`. Its gatsby-node creates a page per Mdx node with the Gatsby 5 component path
 * `${template}?__contentFilePath=${contentFilePath}`, the template queries the Mdx fields and
 * passes components to the content with MDXProvider, a post imports a component itself, the index
 * page queries `excerpt`, and src/pages/about.mdx is a page of its own.
 */

const site = path.resolve(import.meta.dirname, "fixtures/mdx-blog")
const bin = path.resolve(import.meta.dirname, "../../goatly/bin/goatly.js")
const SERVE_PORT = await freePort()
const DEVELOP_PORT = await freePort()

const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
/** the page's `<main>` (or for the about page, its body), on one line */
const main = (p: string) => {
  const html = read(p).replace(/\r?\n/g, " ")
  return html.slice(html.indexOf("<main>"), html.indexOf("</main>") + 7)
}

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

describe("e2e: @goatly/mdx", () => {
  let output = ""
  beforeAll(() => {
    clean()
    output = execFileSync(process.execPath, [bin, "build", "--verbose"], {
      cwd: site,
      encoding: "utf8",
      stdio: "pipe",
    })
  })

  describe("build", () => {
    it("builds without warnings", () => {
      expect(output).not.toMatch(/^warn /m)
    })

    it("renders the template with the MDX content as children, and its page query and Head", () => {
      const html = main("posts/hello-world/index.html")
      expect(html).toContain(`<h1 class="post-title">Hello World</h1><time>2026-01-02</time>`)
      expect(read("posts/hello-world/index.html")).toContain("<title>Hello World</title>")
      expect(html).toContain("<p>The first post, with <strong>bold</strong> text")
      // the component the MDX file imports
      expect(html).toContain(
        `<button type="button" class="counter">Clicked <!-- -->3<!-- --> times`,
      )
      expect(html).toContain(`<a href="/">Back</a></main>`)
    })

    it("applies the remark plugins of mdxOptions and gatsbyRemarkPlugins", () => {
      // remark-gfm: strikethrough and tables
      const hello = main("posts/hello-world/index.html")
      expect(hello).toContain("<del>struck</del>")
      expect(hello).toMatch(/<table><thead><tr><th>Plugin<\/th><th>Works<\/th><\/tr><\/thead>/)
      // the gatsby-remark plugin, with its options
      expect(main("posts/second-post/index.html")).toContain("LOUD!")
    })

    it("gives the MDX content the components of MDXProvider", () => {
      const html = main("posts/second-post/index.html")
      expect(html).toContain(`<aside class="callout">A component from MDXProvider.</aside>`)
      expect(html).toContain(`<h2 class="post-heading">Heading from MDX</h2>`)
      expect(main("posts/hello-world/index.html")).toContain(
        `<h2 class="post-heading">A table</h2>`,
      )
    })

    it("resolves tableOfContents, headings, wordCount and timeToRead", () => {
      const html = main("posts/hello-world/index.html")
      expect(html).toContain(`<nav class="toc"><a href="#a-table">A table</a></nav>`)
      expect(html).toContain(
        `<p class="stats">16<!-- --> words, <!-- -->1<!-- --> min,<!-- --> <!-- -->h2:A table</p>`,
      )
    })

    it("compiles .md files as MDX by default, as gatsby-plugin-mdx 5 does", () => {
      const html = main("posts/markdown-with-jsx/index.html")
      expect(html).toContain(
        `<aside class="callout">A component from MDXProvider, in a .md file.</aside>`,
      )
      expect(html).toContain(`<h2 class="post-heading">Its only heading</h2>`)
    })

    it("resolves the Mdx fields of gatsby-plugin-mdx's schema (frontmatter, excerpt)", () => {
      const html = read("index.html")
      expect(html).toContain(`<a href="/posts/hello-world/">Hello World</a>`)
      expect(html).toContain(`<p class="excerpt">The first post, with bold text and a st…</p>`)
      expect(html).toContain(`<p class="excerpt">Some words from the second post: LOUD!.</p>`)
      expect(html).toContain(`<p class="excerpt">A Markdown file, compiled as MDX by…</p>`)
      const data = JSON.parse(read("page-data/posts/second-post/page-data.json"))
      expect(data.result.data.mdx.frontmatter).toEqual({ title: "Second Post", date: "2026-02-03" })
    })

    it("builds an MDX file in src/pages as a page, with its page query and frontmatter", () => {
      const html = read("about/index.html")
      expect(html).toContain("<h1>About this blog</h1>")
      // (the `graphql` tag of its `export const query` is compiled away, as in other pages)
      expect(html).toContain(
        `<p>An MDX file in src/pages is a page of its own, of <span class="site-title">MDX blog fixture</span>.</p>`,
      )
      const data = JSON.parse(read("page-data/about/page-data.json"))
      expect(data.result.pageContext.frontmatter).toEqual({ title: "About this blog" })
      expect(data.result.data.site.siteMetadata.title).toBe("MDX blog fixture")
    })
  })

  describe.skipIf(!chromium)("serve", () => {
    let child: ChildProcess | undefined
    beforeAll(async () => {
      child = spawn(process.execPath, [bin, "serve", "-p", String(SERVE_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, `localhost:${SERVE_PORT}`, "serve")
    })
    afterAll(() => stopProcess(child))

    it("hydrates the MDX content and navigates between MDX pages", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`http://localhost:${SERVE_PORT}/posts/hello-world/`)
        await page.click(".counter")
        await expect.poll(() => page.textContent(".counter")).toBe("Clicked 4 times")
        await page.evaluate(() => ((window as any).__notReloaded = true))
        await page.click(`a[href="/"]`)
        await page.click(`a[href="/posts/second-post/"]`)
        await page.waitForURL("**/posts/second-post/")
        await expect.poll(() => page.textContent(".callout")).toBe("A component from MDXProvider.")
        expect(await page.textContent(".post-title")).toBe("Second Post")
        expect(await page.evaluate(() => (window as any).__notReloaded)).toBe(true)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })

  describe.skipIf(!chromium)("develop", () => {
    const post = path.join(site, "content/posts/second-post.mdx")
    const original = fs.readFileSync(post, "utf8")
    let child: ChildProcess | undefined
    beforeAll(async () => {
      clean()
      child = spawn(process.execPath, [bin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(async () => {
      fs.writeFileSync(post, original)
      await stopProcess(child)
    })

    it("renders MDX pages and updates them when the MDX file changes", async () => {
      const ssr = await (await fetch(`http://localhost:${DEVELOP_PORT}/posts/second-post/`)).text()
      expect(ssr).toContain(`<aside class="callout">A component from MDXProvider.</aside>`)
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        // (hydrated: the counter counts; then the other post is loaded by client-side navigation)
        await page.goto(`http://localhost:${DEVELOP_PORT}/posts/hello-world/`)
        await expect
          .poll(async () => {
            await page.click(".counter")
            return page.textContent(".counter")
          })
          .not.toBe("Clicked 3 times")
        await page.click(`a[href="/"]`)
        await page.click(`a[href="/posts/second-post/"]`)
        await page.waitForURL("**/posts/second-post/")
        await expect.poll(() => page.textContent(".callout")).toBe("A component from MDXProvider.")
        fs.writeFileSync(post, original.replace("A component from MDXProvider.", "Edited callout."))
        await expect.poll(() => page.textContent(".callout")).toBe("Edited callout.")
        expect(await page.textContent(".post-title")).toBe("Second Post")
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
