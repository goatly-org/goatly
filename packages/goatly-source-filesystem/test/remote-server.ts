import http from "node:http"
import type { AddressInfo } from "node:net"
import zlib from "node:zlib"

/** the start of a PNG file: enough for file-type to tell its type */
export const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
])

interface LoggedRequest {
  path: string
  headers: http.IncomingHttpHeaders
  status: number
}

export interface TestServer {
  url: string
  /** the requests so far, in order */
  log: LoggedRequest[]
  /** requests by path: their statuses */
  statuses(): Record<string, number[]>
  /** the photo's content and ETag (to change it between builds) */
  photo: { body: string; etag: string }
  reset(): void
  close(): Promise<void>
}

/**
 * A local HTTP server for downloads: files with and without ETags or extensions, basic
 * authentication, gzip, redirects (to the query's URL, endless, none), failures (one 503, 404s, a cut connection), a request that
 * waits forever and one that stalls in its body, and a slow file (for the concurrency limit).
 */
export async function startServer(): Promise<TestServer> {
  const log: LoggedRequest[] = []
  const photo = { body: "photo v1", etag: `"photo-v1"` }
  let flaky = 0
  let running = 0
  const server = http.createServer((req, res) => {
    const [pathname, query = ""] = req.url!.split("?")
    const path = decodeURI(pathname!)
    const reply = (
      status: number,
      body?: string | Buffer,
      headers: http.OutgoingHttpHeaders = {},
    ) => {
      log.push({ path, headers: req.headers, status })
      res.writeHead(status, headers)
      res.end(body)
    }
    switch (path) {
      case "/files/photo.jpg":
        // (with the length of the file, which a 304 may tell: no body follows)
        if (req.headers["if-none-match"] === photo.etag)
          return reply(304, undefined, {
            ETag: photo.etag,
            "Content-Length": Buffer.byteLength(photo.body),
          })
        return reply(200, photo.body, { ETag: photo.etag })
      case "/files/no-etag.txt":
      case "/files/a bé.txt":
      case "/files/a:b.txt":
        return reply(200, `content of ${path}`)
      case "/images/extensionless":
        return reply(200, PNG)
      case "/files/unknown-type":
        return reply(200, "plain text without an extension")
      case "/auth/secret.txt":
        if (req.headers.authorization !== `Basic ${Buffer.from("user:pass").toString("base64")}`)
          return reply(401, "who are you?")
        return reply(200, "the secret")
      case "/headers/echo.txt":
        return reply(200, String(req.headers["x-test"]))
      case "/flaky.txt":
        return flaky++ === 0 ? reply(503, "try again") : reply(200, "worked the second time")
      case "/missing.txt":
        return reply(404, "not here")
      case "/gzip.txt":
        return reply(200, zlib.gzipSync("unzipped"), { "Content-Encoding": "gzip" })
      case "/redirect":
        return reply(302, undefined, { Location: "/files/no-etag.txt" })
      case "/redirect-to":
        return reply(302, undefined, { Location: decodeURIComponent(query) })
      case "/loop":
        return reply(302, undefined, { Location: "/loop" })
      case "/no-location":
        return reply(300, "which one?")
      case "/truncated.bin":
        log.push({ path, headers: req.headers, status: 200 })
        res.writeHead(200, { "Content-Length": 100 })
        res.write("only ten b")
        return void setTimeout(() => res.destroy(), 20)
      case "/never-answers":
        return void log.push({ path, headers: req.headers, status: 0 })
      case "/stalls.txt":
        log.push({ path, headers: req.headers, status: 200 })
        res.writeHead(200, { "Content-Length": 100 })
        return void res.write("the first bytes, then nothing")
      default:
        if (path.startsWith("/slow/")) {
          running++
          const most = running
          return void setTimeout(() => {
            running--
            reply(200, String(most))
          }, 50)
        }
        return reply(404, "unknown")
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    log,
    photo,
    statuses() {
      const out: Record<string, number[]> = {}
      for (const { path, status } of log) (out[path] ??= []).push(status)
      return out
    },
    reset() {
      log.length = 0
      flaky = 0
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
