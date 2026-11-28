import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { beforeAll, describe, expect, it } from "vitest"

const site = path.resolve(import.meta.dirname, "../../../examples/gallery")
const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const exists = (url: string) => fs.existsSync(path.join(site, "public", url.split("?")[0]!))

describe("e2e: the gallery example (gatsby-plugin-image, -sharp, transformer-sharp, manifest)", () => {
  let html = ""
  beforeAll(() => {
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, LITTLE_GATSBY_SILENT: "1" },
    })
    html = read("index.html")
  })

  it("renders GatsbyImage from gatsbyImageData, with the images sharp generated", () => {
    const srcsets = [...html.matchAll(/<source type="image\/(avif|webp)"[^>]*srcSet="([^"]+)"/g)]
    expect(srcsets.map((m) => m[1])).toEqual(expect.arrayContaining(["avif", "webp"]))
    for (const name of ["dawn", "dusk", "forest", "sea"]) {
      const img = html.match(
        new RegExp(`<img[^>]*data-src="([^"]+/${name}\\.jpg)"[^>]*alt="${name}"`),
      )
      expect(img, name).not.toBeNull()
      expect(exists(img![1]!)).toBe(true)
    }
    for (const [, , set] of srcsets)
      for (const url of set!.split(",").map((s) => s.trim().split(" ")[0]!))
        expect(exists(url), url).toBe(true)
    // the blurred placeholder
    expect(html).toContain('data-placeholder-image="" ')
  })

  it("renders StaticImage with the image data its preprocessSource generated", () => {
    const img = html.match(/<img[^>]*data-src="([^"]+\/icon\.png)"[^>]*alt=""/)
    expect(img).not.toBeNull()
    expect(exists(img![1]!)).toBe(true)
    expect(html).not.toContain("No data found for image")
  })

  it("writes the web app manifest, its icons and the head tags", () => {
    const manifest = JSON.parse(read("manifest.webmanifest"))
    expect(manifest).toMatchObject({ short_name: "Gallery", theme_color: "#663399" })
    expect(manifest.icons).toHaveLength(8)
    for (const icon of manifest.icons) expect(exists(icon.src), icon.src).toBe(true)
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest"')
    expect(html).toContain('<meta name="theme-color" content="#663399"/>')
    expect(exists("favicon-32x32.png")).toBe(true)
  })
})
