import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createPartytownSnippet,
  handlePartytownProxy,
  isProxiedUrlAllowed,
  partytownRedirects,
  proxiedScriptUrl,
} from "../src/node/partytown"

describe("partytown: proxied URL allowlist", () => {
  const allowed = [
    "https://www.googletagmanager.com/gtag/js?id=G-1",
    "https://example.com",
    "https://cdn.example.com/a.js",
    "not a url",
    42,
  ]

  it("allows exactly the configured URLs (like Gatsby and its hosting redirects)", () => {
    expect(isProxiedUrlAllowed("https://www.googletagmanager.com/gtag/js?id=G-1", allowed)).toBe(
      true,
    )
    expect(isProxiedUrlAllowed("https://cdn.example.com/a.js", allowed)).toBe(true)
    // normalized comparison
    expect(isProxiedUrlAllowed("https://example.com/", allowed)).toBe(true)
    expect(isProxiedUrlAllowed("HTTPS://CDN.EXAMPLE.COM/a.js", allowed)).toBe(true)
  })

  it("rejects everything else", () => {
    expect(isProxiedUrlAllowed("https://www.googletagmanager.com/gtag/js?id=G-2", allowed)).toBe(
      false,
    )
    expect(isProxiedUrlAllowed("https://www.googletagmanager.com/gtag/js?id=G-1&x", allowed)).toBe(
      false,
    )
    expect(isProxiedUrlAllowed("https://example.com/anything.js", allowed)).toBe(false)
    expect(isProxiedUrlAllowed("https://example.com.evil.net/", allowed)).toBe(false)
    expect(isProxiedUrlAllowed("https://example.com@evil.net/", allowed)).toBe(false)
    expect(isProxiedUrlAllowed("http://cdn.example.com/a.js", allowed)).toBe(false)
    expect(isProxiedUrlAllowed("https://user:pw@cdn.example.com/a.js", allowed)).toBe(false)
    expect(isProxiedUrlAllowed("file:///etc/passwd", ["file:///etc/passwd"])).toBe(false)
    expect(isProxiedUrlAllowed("javascript:alert(1)", ["javascript:alert(1)"])).toBe(false)
    expect(isProxiedUrlAllowed("/relative.js", allowed)).toBe(false)
    expect(isProxiedUrlAllowed("not a url", allowed)).toBe(false)
  })

  it("encodes script URLs for the proxy and creates status 200 redirects", () => {
    expect(proxiedScriptUrl("https://a.com/x.js?a=1&b=2", "/prefix")).toBe(
      "/prefix/__third-party-proxy?url=https%3A%2F%2Fa.com%2Fx.js%3Fa%3D1%26b%3D2",
    )
    expect(partytownRedirects(["https://a.com/x.js", "nope", "https://a.com/x.js"])).toEqual([
      {
        fromPath: "/__third-party-proxy?url=https%3A%2F%2Fa.com%2Fx.js",
        toPath: "https://a.com/x.js",
        statusCode: 200,
      },
    ])
  })
})

describe("partytown: third-party proxy", () => {
  let upstream: http.Server
  let proxy: http.Server
  let upstreamOrigin = ""
  let proxyOrigin = ""
  const upstreamRequests: http.IncomingHttpHeaders[] = []

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      upstreamRequests.push(req.headers)
      if (req.url === "/script.js") {
        res.setHeader("content-type", "text/javascript")
        res.setHeader("cache-control", "max-age=60")
        res.setHeader("set-cookie", "tracking=1")
        res.end("console.log('third party')")
      } else if (req.url === "/redirect-inside") {
        res.writeHead(302, { location: "/script.js" })
        res.end()
      } else if (req.url === "/redirect-outside") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" })
        res.end()
      } else {
        res.statusCode = 404
        res.end("nope")
      }
    })
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r))
    upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
    const allowed = [
      `${upstreamOrigin}/script.js`,
      `${upstreamOrigin}/redirect-inside`,
      `${upstreamOrigin}/redirect-outside`,
    ]
    proxy = http.createServer(async (req, res) => {
      if (await handlePartytownProxy(req, res, allowed, "/prefix")) return
      res.statusCode = 418
      res.end("not handled")
    })
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r))
    proxyOrigin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  })
  afterAll(() => {
    upstream?.close()
    proxy?.close()
  })

  const viaProxy = (target: string, init?: RequestInit) =>
    fetch(`${proxyOrigin}/prefix/__third-party-proxy?url=${encodeURIComponent(target)}`, init)

  it("proxies allowed URLs without passing cookies in either direction", async () => {
    const res = await viaProxy(`${upstreamOrigin}/script.js`, {
      headers: { cookie: "session=secret" },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/javascript")
    expect(res.headers.get("cache-control")).toBe("max-age=60")
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(await res.text()).toBe("console.log('third party')")
    expect(upstreamRequests.at(-1)!.cookie).toBeUndefined()
  })

  it("refuses URLs that are not configured", async () => {
    const res = await viaProxy(`${upstreamOrigin}/other.js`)
    expect(res.status).toBe(403)
    expect(await res.text()).toContain("partytownProxiedURLs")
    expect((await viaProxy("http://169.254.169.254/latest/meta-data")).status).toBe(403)
  })

  it("follows redirects to allowed URLs and passes other redirects to the browser", async () => {
    const inside = await viaProxy(`${upstreamOrigin}/redirect-inside`)
    // /script.js is allowed as well
    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe("console.log('third party')")
    const requests = upstreamRequests.length
    const outside = await viaProxy(`${upstreamOrigin}/redirect-outside`, { redirect: "manual" })
    expect(outside.status).toBe(302)
    expect(outside.headers.get("location")).toBe("http://169.254.169.254/latest/meta-data")
    // the server never fetched the redirect target
    expect(upstreamRequests.length).toBe(requests + 1)
  })

  it("validates the request", async () => {
    expect((await fetch(`${proxyOrigin}/prefix/__third-party-proxy`)).status).toBe(400)
    expect(
      (await viaProxy(`${upstreamOrigin}/script.js`, { method: "POST", body: "x" })).status,
    ).toBe(405)
    // other paths are left to the next handler
    expect((await fetch(`${proxyOrigin}/__third-party-proxy?url=x`)).status).toBe(418)
    expect((await fetch(`${proxyOrigin}/prefix/page`)).status).toBe(418)
  })
})

describe("partytown: snippet", () => {
  /** evaluates the config part of the snippet like a browser would */
  function configOf(snippet: string) {
    const configCode = snippet.slice(0, snippet.indexOf("/* Partytown"))
    const win: Record<string, any> = { crossOriginIsolated: true }
    new Function("window", "navigator", configCode.replace(/\(window,/, "(arguments[0],"))(win, {})
    return win.partytown
  }

  it("configures the library path, forwarded functions and resolveUrl", async () => {
    const snippetFor = await createPartytownSnippet({
      basePath: "/prefix",
      proxiedURLs: ["https://www.googletagmanager.com/gtag/js?id=G-1", "garbage"],
    })
    const config = configOf(snippetFor(["dataLayer.push"]))
    expect(config.lib).toBe("/prefix/~partytown/")
    expect(config.forward).toEqual(["dataLayer.push"])
    const resolveUrl = new Function(`return ${config.resolveUrl}`)()
    const location = new URL("https://site.test/prefix/page")
    const proxied = resolveUrl(
      new URL("https://www.googletagmanager.com/gtag/js?id=G-1"),
      location,
      "script",
    )
    // same URL as the redirect created for hosting providers
    expect(proxied.href).toBe(
      "https://site.test/prefix/__third-party-proxy?url=https%3A%2F%2Fwww.googletagmanager.com%2Fgtag%2Fjs%3Fid%3DG-1",
    )
    expect(
      partytownRedirects(["https://www.googletagmanager.com/gtag/js?id=G-1"])[0]!.fromPath,
    ).toBe(proxied.pathname.replace(/^\/prefix/, "") + proxied.search)
    for (const [url, type] of [
      ["https://www.googletagmanager.com/gtag/js?id=G-2", "script"],
      ["https://evil.test/x.js", "script"],
      ["https://site.test/x.js", "script"],
      ["https://www.googletagmanager.com/gtag/js?id=G-1", "fetch"],
    ])
      expect(resolveUrl(new URL(url!), location, type)).toBeUndefined()
  })

  it("omits resolveUrl without proxied URLs and cannot end the inline script", async () => {
    const snippetFor = await createPartytownSnippet({ basePath: "", proxiedURLs: [] })
    const snippet = snippetFor(["</script><script>alert(1)//"])
    expect(snippet).not.toMatch(/<\/script/i)
    const tricky = snippetFor(["a<!--<script>b"])
    expect(tricky).not.toMatch(/<!--|<script/i)
    // still valid JavaScript with the original value
    expect(configOf(tricky).forward).toEqual(["a<!--<script>b"])
    expect(configOf(snippetFor([])).resolveUrl).toBeUndefined()
    expect(configOf(snippetFor([])).lib).toBe("/~partytown/")
  })
})
