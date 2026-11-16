import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import sirv from "sirv"
import { loadConfigFile, normalizeConfig } from "./config"
import { reporter } from "./reporter"
import { pick } from "../runtime/router/utils"
import { handlePartytownProxy } from "./partytown"

export interface ServeOptions {
  directory: string
  host: string
  port: number
  prefixPaths?: boolean
  open?: boolean
}

/** `gatsby serve` – serves `public/` like a static host would (404.html for unknown paths). */
export async function serve(options: ServeOptions) {
  const publicDir = path.join(options.directory, "public")
  if (!fs.existsSync(publicDir))
    reporter.panic(`No "public" directory found. Run "little-gatsby build" first.`)
  const { config: raw } = await loadConfigFile(options.directory)
  const config = normalizeConfig(typeof raw === "function" ? {} : raw)
  const prefix = options.prefixPaths ? config.pathPrefix : ""
  const assets = sirv(publicDir, {
    etag: true,
    extensions: ["html"],
    setHeaders(res, pathname) {
      if (pathname.startsWith("/assets/"))
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable")
      else res.setHeader("Cache-Control", "public, max-age=0, must-revalidate")
    },
  })
  const notFound = path.join(publicDir, "404.html")
  let matchPaths: Array<{ path: string; matchPath: string }> = []
  try {
    matchPaths = JSON.parse(
      fs.readFileSync(path.join(options.directory, ".cache", "match-paths.json"), "utf8"),
    )
  } catch {}
  const matchRoutes = matchPaths.map((m) => ({ path: m.matchPath, page: m.path }))
  const proxiedURLs = config.partytownProxiedURLs ?? []
  const server = http.createServer(async (req, res) => {
    let url = req.url ?? "/"
    if (prefix) {
      if (!url.startsWith(prefix)) {
        res.statusCode = 404
        res.end("Not found")
        return
      }
      url = url.slice(prefix.length) || "/"
      req.url = url
    }
    // Partytown: proxy for off-main-thread scripts (`partytownProxiedURLs`)
    try {
      if (await handlePartytownProxy(req, res, proxiedURLs)) return
    } catch (e) {
      reporter.error(`Proxying ${req.url} failed`, e as Error)
      if (!res.headersSent) res.statusCode = 500
      res.end()
      return
    }
    assets(req, res, () => {
      // client-only routes: serve the HTML of the page owning the matchPath
      const matched = matchRoutes.length ? (pick(matchRoutes, url.split("?")[0]!) as any) : null
      if (matched) {
        const file = path.join(
          publicDir,
          matched.route.page.replace(/^\//, ""),
          matched.route.page.endsWith(".html") ? "" : "index.html",
        )
        if (fs.existsSync(file)) {
          res.setHeader("Content-Type", "text/html; charset=utf-8")
          fs.createReadStream(file).pipe(res)
          return
        }
      }
      res.statusCode = 404
      if (fs.existsSync(notFound)) {
        res.setHeader("Content-Type", "text/html; charset=utf-8")
        fs.createReadStream(notFound).pipe(res)
      } else res.end("Not found")
    })
  })
  await new Promise<void>((resolve) => server.listen(options.port, options.host, resolve))
  reporter.info(
    `You can now view your site in the browser running on http://${options.host}:${options.port}${prefix}/`,
  )
  return server
}
