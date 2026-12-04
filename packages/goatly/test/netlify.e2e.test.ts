import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { beforeAll, describe, expect, it } from "vitest"

/**
 * gatsby-plugin-netlify from npm, unchanged: the public/_headers and public/_redirects files it
 * writes in onPostBuild, from its options, the createRedirect calls and client-only routes of the
 * site, and the files of the build (the caching headers come from public/webpack.stats.json, which
 * goatly writes in Gatsby's shape; without it the plugin fails the build). The fixture is
 * test/fixtures/netlify.
 */

const site = path.resolve(import.meta.dirname, "fixtures/netlify")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")

// (the plugin joins its lines with \n; the site's own static/_redirects may have \r\n on Windows)
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8").replace(/\r/g, "")
const files = (dir: string) => fs.readdirSync(path.join(site, "public", dir))

/** _headers as { path: [header, …] }, in the file's order */
function headers(): Record<string, string[]> {
  const text = read("_headers")
  expect(text.startsWith("## Created with gatsby-plugin-netlify\n")).toBe(true)
  const result: Record<string, string[]> = {}
  let current: string[] | undefined
  for (const line of text.split("\n").slice(1)) {
    if (!line.trim()) continue
    if (line.startsWith("  ")) current!.push(line.trim())
    else result[line] = current = []
  }
  return result
}

function build(env: Record<string, string> = {}) {
  return execFileSync(process.execPath, [bin, "build"], {
    cwd: site,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, ...env },
  })
}

function clean() {
  fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
  fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
}

const IMMUTABLE = "Cache-Control: public, max-age=31536000, immutable"
const REDIRECTS = [
  "## Created with gatsby-plugin-netlify",
  "/old/  /about/  301",
  "/temp/  /  302",
  "/api/*  https://api.example.com/:splat  200",
  "/forced/  /about/  301!",
  "/de/*  /de/404.html  404  Language=de",
]

describe("e2e: gatsby-plugin-netlify", () => {
  describe("build", () => {
    beforeAll(() => {
      clean()
      build()
    })

    it("writes webpack.stats.json: the files of the client entry and of each page component", () => {
      const stats = JSON.parse(read("webpack.stats.json"))
      const groups = stats.assetsByChunkName as Record<string, string[]>
      expect(Object.keys(groups).sort()).toEqual([
        "app",
        "component---src-pages-about-jsx",
        "component---src-pages-app-jsx",
        "component---src-pages-index-jsx",
      ])
      const [entry] = groups.app!
      expect(entry).toMatch(/^assets\/app-[\w-]+\.js$/)
      const about = groups["component---src-pages-about-jsx"]!
      // its JS, its CSS, the image it imports, and the entry it imports from
      expect(about.some((f) => /^assets\/about-[\w-]+\.js$/.test(f))).toBe(true)
      expect(about.some((f) => /^assets\/about-[\w-]+\.css$/.test(f))).toBe(true)
      expect(about.some((f) => /^assets\/dots-[\w-]+\.svg$/.test(f))).toBe(true)
      expect(about).toContain(entry)
      for (const f of Object.values(groups).flat())
        expect(fs.existsSync(path.join(site, "public", f))).toBe(true)
      expect(stats.namedChunkGroups.app).toEqual({ name: "app", assets: [{ name: entry }] })
    })

    it("writes _headers with the security headers merged into the site's own", () => {
      const h = headers()
      // the site's X-Frame-Options replaces the default DENY
      expect(h["/*"]).toEqual([
        "X-Frame-Options: SAMEORIGIN",
        "X-XSS-Protection: 1; mode=block",
        "X-Content-Type-Options: nosniff",
        "Referrer-Policy: same-origin",
        "Permissions-Policy: interest-cohort=()",
      ])
      expect(h["/about/"]).toEqual(["X-About: yes", "X-Fixture: netlify"])
      // allPageHeaders: every page
      for (const page of ["/", "/app/"]) expect(h[page]).toEqual(["X-Fixture: netlify"])
    })

    it("gives every content-hashed file of the build immutable caching headers", () => {
      const h = headers()
      const hashed = files("assets")
      expect(hashed.length).toBeGreaterThanOrEqual(5)
      for (const file of hashed) expect(h[`/assets/${file}`]).toEqual([IMMUTABLE])
      expect(h["/static/*"]).toEqual([IMMUTABLE])
      expect(h["/sw.js"]).toEqual(["Cache-Control: no-cache"])
      // HTML and page data are not cached
      for (const p of Object.keys(h)) expect(p).not.toMatch(/page-data|\.html$/)
    })

    it("writes _redirects: the site's static rules, createRedirect calls and client-only routes", () => {
      expect(read("_redirects").split("\n")).toEqual([
        "# rules of the site itself (static/), which gatsby-plugin-netlify keeps",
        "/blog/*  https://blog.example.com/:splat  301",
        "",
        ...REDIRECTS,
        "/app/*  /app/  200",
      ])
    })

    it("doesn't repeat its rules when it builds again without deleting public/", () => {
      build()
      const lines = read("_redirects").split("\n")
      expect(lines.filter((l) => l === REDIRECTS[0])).toHaveLength(1)
      expect(lines.filter((l) => l.startsWith("/blog/*"))).toHaveLength(1)
    })
  })

  describe("build with the defaults turned off", () => {
    beforeAll(() => {
      clean()
      build({ NETLIFY_VARIANT: "options" })
    })

    it("follows mergeSecurityHeaders, mergeCachingHeaders and transformHeaders", () => {
      expect(headers()).toEqual({ "/about/": ["X-About: yes", "X-Path: /about/"] })
    })

    it("follows generateMatchPathRewrites", () => {
      expect(read("_redirects").split("\n").slice(3)).toEqual(REDIRECTS)
    })
  })
})
