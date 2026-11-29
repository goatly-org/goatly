import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createApp } from "../src/node/develop/express-compat"

describe("dev server app: res.sendFile (Express 4 semantics)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-sendfile-"))
  /** a root inside a dot directory: only segments below root count as dotfiles */
  const dotRoot = path.join(root, ".site")
  let server: http.Server
  let base = ""
  const get = async (p: string) => {
    const res = await fetch(`${base}${p}`)
    return { path: p, status: res.status, body: await res.text() }
  }
  beforeAll(async () => {
    fs.writeFileSync(path.join(root, "keycloak-init.html"), "<p>init</p>")
    fs.writeFileSync(path.join(root, "my file.html"), "spaced")
    fs.writeFileSync(path.join(root, "100%.html"), "percent")
    fs.writeFileSync(path.join(root, ".secret.html"), "dot")
    fs.mkdirSync(path.join(root, ".git"))
    fs.writeFileSync(path.join(root, ".git", "config"), "git config")
    fs.mkdirSync(dotRoot)
    fs.writeFileSync(path.join(dotRoot, "index.html"), "in dot root")
    fs.writeFileSync(path.join(path.dirname(root), "outside.html"), "outside")
    const app = createApp()
    // as in a site's onCreateDevServer: serve static/*.html, fall through when missing
    // (req.path is not decoded, as in Express – handlers decode it themselves)
    app.get(/\.html?$/, (req: any, res: any, next: any) => {
      res.sendFile(decodeURIComponent(req.path), { root }, (error?: Error) => {
        if (error && !res.headersSent) next()
      })
    })
    app.get("/static/*", (req: any, res: any) =>
      res.sendFile(decodeURIComponent(req.path.slice("/static".length)), { root }),
    )
    // absolute paths built from the request, without root
    app.get("/abs-file/*", (req: any, res: any) =>
      res.sendFile(root + decodeURIComponent(req.path.slice("/abs-file".length))),
    )
    app.get("/abs", (_req: any, res: any) => res.sendFile(path.join(root, "keycloak-init.html")))
    app.get("/missing", (_req: any, res: any) => res.sendFile(path.join(root, "nope.html")))
    app.get("/literal", (req: any, res: any) => res.sendFile(req.query.f, { root }))
    app.get("/dotfiles/:mode/*", (req: any, res: any) =>
      res.sendFile(req.path.split("/").pop(), { root, dotfiles: req.params.mode }),
    )
    app.get("/dot-root", (_req: any, res: any) => res.sendFile("index.html", { root: dotRoot }))
    app.get("/dot-abs", (_req: any, res: any) => res.sendFile(path.join(dotRoot, "index.html")))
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
    expect(await get("/my%20file.html")).toMatchObject({ status: 200, body: "spaced" })
  })

  it("passes errors to the callback: missing files, dotfiles and paths escaping root fall through", async () => {
    for (const p of ["/nope.html", "/.secret.html", "/..%2Foutside.html", "/%2e%2e/outside.html"])
      expect(await get(p)).toEqual({ path: p, status: 299, body: "fell through" })
  })

  it("applies the dotfiles option to every segment below root", async () => {
    // without the option, `send` (Express 4) only ignores a file whose own name is a dotfile
    expect(await get("/static/.git/config")).toMatchObject({ status: 200, body: "git config" })
    expect(await get("/dotfiles/deny/.secret.html")).toMatchObject({ status: 403 })
    expect(await get("/dotfiles/allow/.secret.html")).toMatchObject({ status: 200, body: "dot" })
    // root itself may be in a dot directory, and so may an absolute path (a site in ~/.projects)
    expect(await get("/dot-root")).toMatchObject({ status: 200, body: "in dot root" })
    expect(await get("/dot-abs")).toMatchObject({ status: 200, body: "in dot root" })
  })

  it("rejects `..` without root too", async () => {
    expect(await get("/abs-file/..%2Foutside.html")).toMatchObject({ status: 403 })
    expect(await get("/abs-file/keycloak-init.html")).toMatchObject({
      status: 200,
      body: "<p>init</p>",
    })
  })

  it("uses the path as given, without URL-decoding it", async () => {
    expect(await get(`/literal?f=${encodeURIComponent("/100%.html")}`)).toMatchObject({
      status: 200,
      body: "percent",
    })
    expect(await get(`/literal?f=${encodeURIComponent("/my%20file.html")}`)).toMatchObject({
      status: 404,
    })
    expect(await get(`/literal?f=${encodeURIComponent("/..%2Foutside.html")}`)).toMatchObject({
      status: 404,
    })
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
    const res = await fetch(`http://127.0.0.1:${(s.address() as any).port}/f.html`, {
      method: "HEAD",
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-length")).toBe("11")
    await new Promise((r) => s.close(r))
  })
})
