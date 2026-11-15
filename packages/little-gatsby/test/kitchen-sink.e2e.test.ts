import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const site = path.resolve(import.meta.dirname, "fixtures/kitchen-sink")
const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

describe("e2e: kitchen sink (local TS plugin, collection routes, slices, pathPrefix, trailingSlash never)", () => {
  beforeAll(() => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1" },
    })
  })

  it("sources nodes from a local TypeScript plugin with validated options and type builders", () => {
    const html = read("index.html")
    expect(html).toContain("Product 3")
    expect(html).toContain("$30")
    // sorted by price DESC
    expect(html.indexOf("Product 3")).toBeLessThan(html.indexOf("Product 1"))
  })

  it("creates collection route pages and gatsbyPath links (trailingSlash: never, pathPrefix)", () => {
    const html = read("products/product-2/index.html")
    expect(html).toContain("<h1>Product 2</h1>")
    expect(html).toContain('data-testid="param">product-2<')
    expect(read("index.html")).toContain('href="/prefix/products/product-1"')
  })

  it("renders slices with sliceContext and placeholder props", () => {
    expect(read("index.html")).toMatch(
      /<header data-testid="slice">Hello from a slice(<!-- -->)? (<!-- -->)?\(index\)<\/header>/,
    )
    expect(JSON.parse(read("slice-data/header.json")).result.sliceContext.greeting).toBe(
      "Hello from a slice",
    )
  })

  it("applies the path prefix to assets, page data and withPrefix", () => {
    const html = read("about/index.html")
    expect(html).toMatch(/src="\/prefix\/assets\/app-[^"]+\.js"/)
    expect(html).toContain('href="/prefix/page-data/about/page-data.json"')
    expect(html).toContain('data-prefixed="/prefix/x"')
  })

  it("records redirects with the path prefix", () => {
    const redirects = JSON.parse(fs.readFileSync(path.join(site, ".cache/redirects.json"), "utf8"))
    expect(redirects[0]).toMatchObject({
      fromPath: "/prefix/old",
      toPath: "/prefix/about",
      redirectInBrowser: true,
    })
  })
})

describe("e2e: kitchen sink in develop", () => {
  let child: ChildProcess
  const port = 8456
  beforeAll(async () => {
    child = spawn(process.execPath, [bin, "develop", "-p", String(port)], {
      cwd: site,
      stdio: "pipe",
    })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("dev server did not start")), 60_000)
      let output = ""
      child.stdout!.on("data", (d) => {
        output += String(d)
        if (output.includes("/___graphql")) {
          clearTimeout(timer)
          resolve()
        }
      })
      child.stderr!.on("data", (d) => (output += String(d)))
      child.on("exit", (code) => reject(new Error(`dev server exited with ${code}:\n${output}`)))
    })
  })
  afterAll(() => {
    child?.kill()
  })

  it("serves onCreateDevServer routes (Express compatible app)", async () => {
    const res = await fetch(`http://localhost:${port}/api/hello/world`)
    expect(await res.json()).toEqual({ hello: "world" })
  })

  it("server-renders pages and serves page-data", async () => {
    const html = await (await fetch(`http://localhost:${port}/products/product-1`)).text()
    expect(html).toContain("<h1>Product 1</h1>")
    // CSS required from a CommonJS gatsby-browser.js is inlined during dev SSR
    expect(html).toContain("rgb(1, 2, 3)")
    const pageData = await (
      await fetch(`http://localhost:${port}/page-data/products/product-1/page-data.json`)
    ).json()
    expect(pageData.result.data.product.priceLabel).toBe("$10")
  })

  it("answers GraphQL requests", async () => {
    const res = await fetch(`http://localhost:${port}/___graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ allProduct { totalCount } }" }),
    })
    expect((await res.json()).data.allProduct.totalCount).toBe(3)
  })
})
