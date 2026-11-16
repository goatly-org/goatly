import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createApp } from "../src/node/develop/express-compat"

describe("dev server app: res.sendFile (Express 4 semantics)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-sendfile-"))
  let server: http.Server
  let base = ""
  beforeAll(async () => {
    fs.writeFileSync(path.join(root, "keycloak-init.html"), "<p>init</p>")
    fs.writeFileSync(path.join(root, "my file.html"), "spaced")
    fs.writeFileSync(path.join(root, ".secret.html"), "dot")
    fs.writeFileSync(path.join(path.dirname(root), "outside.html"), "outside")
    const app = createApp()
    // as in a site's onCreateDevServer: serve static/*.html, fall through when missing
    app.get(/\.html?$/, (req: any, res: any, next: any) => {
      res.sendFile(req.path, { root }, (error?: Error) => {
        if (error && !res.headersSent) next()
      })
    })
    app.get("/abs", (_req: any, res: any) => res.sendFile(path.join(root, "keycloak-init.html")))
    app.get("/missing", (_req: any, res: any) => res.sendFile(path.join(root, "nope.html")))
    app.use((_req: any, res: any) => res.status(299).send("fell through"))
    server = http.createServer(app)
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    base = `http://127.0.0.1:${(server.address() as any).port}`
  })
  afterAll(() => new Promise((r) => server.close(r)))

  it("serves files relative to root with a content type, also with a query string", async () => {
    const res = await fetch(`${base}/keycloak-init.html?error=login_required&state=x`)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toMatch(/^text\/html/)
    expect(await res.text()).toBe("<p>init</p>")
    const spaced = await fetch(`${base}/my%20file.html`)
    expect(await spaced.text()).toBe("spaced")
  })

  it("passes errors to the callback: missing files, dotfiles and paths escaping root fall through", async () => {
    for (const p of ["/nope.html", "/.secret.html", "/..%2Foutside.html", "/%2e%2e/outside.html"]) {
      const res = await fetch(`${base}${p}`)
      expect([p, res.status, await res.text()]).toEqual([p, 299, "fell through"])
    }
  })

  it("serves absolute paths and answers 404 without a callback", async () => {
    expect(await (await fetch(`${base}/abs`)).text()).toBe("<p>init</p>")
    expect((await fetch(`${base}/missing`)).status).toBe(404)
  })

  it("sends no body for HEAD", async () => {
    const app = createApp()
    app.head("/f.html", (_req: any, res: any) => res.sendFile("/keycloak-init.html", { root }))
    const s = http.createServer(app)
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r))
    const res = await fetch(`http://127.0.0.1:${(s.address() as any).port}/f.html`, { method: "HEAD" })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-length")).toBe("11")
    await new Promise((r) => s.close(r))
  })
})
