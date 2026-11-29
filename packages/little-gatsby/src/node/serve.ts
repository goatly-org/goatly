import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import sirv from "sirv"
import { loadConfigFile, normalizeConfig } from "./config"
import { reporter } from "./reporter"
import { pick } from "../runtime/router/utils"
import { matchNotFoundEntries, notFoundLookupPath } from "../runtime/not-found"
import type { ResolvedNotFoundPage } from "./not-found-pages"

/** a path with a segment that starts with a dot (but `.well-known`) */
const DOT_PATH_RE = /(^|[\\/])\.(?!well-known([\\/]|$))[^\\/]/

export interface ServeOptions {
  directory: string
  host: string
  port: number
  prefixPaths?: boolean
  open?: boolean
}

/**
 * `gatsby serve` – serves `public/` like a static host would: unknown paths get the 404 page of
 * their section (`notFoundPages`) or 404.html.
 */
export async function serve(options: ServeOptions) {
  const publicDir = path.join(options.directory, "public")
  if (!fs.existsSync(publicDir))
    reporter.panic(`No "public" directory found. Run "little-gatsby build" first.`)
  const { config: raw } = await loadConfigFile(options.directory)
  const config = normalizeConfig(typeof raw === "function" ? {} : raw)
  const prefix = options.prefixPaths ? config.pathPrefix : ""
  const assets = sirv(publicDir, {
    // look files up on each request (like Gatsby's express.static): a rebuild while serving
    // replaces public/, and sirv's startup file index would 404 new files and send stale sizes
    dev: true,
    etag: true,
    extensions: ["html"],
    setHeaders(res, pathname) {
      if (pathname.startsWith("/assets/"))
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable")
      else res.setHeader("Cache-Control", "public, max-age=0, must-revalidate")
    },
  })
  // sirv's `dev` mode has no dotfile filter: like express.static (Gatsby), dot files and directories
  // are not served, except /.well-known/
  const servePublic = (req: http.IncomingMessage, res: http.ServerResponse, next: () => void) => {
    let pathname = (req.url ?? "/").split("?")[0]!
    try {
      pathname = decodeURIComponent(pathname)
    } catch {}
    if (DOT_PATH_RE.test(pathname)) return next()
    assets(req, res, next)
  }
  const notFound = path.join(publicDir, "404.html")
  let matchPaths: Array<{ path: string; matchPath: string }> = []
  try {
    matchPaths = JSON.parse(
      fs.readFileSync(path.join(options.directory, ".cache", "match-paths.json"), "utf8"),
    )
  } catch {}
  const matchRoutes = matchPaths.map((m) => ({ path: m.matchPath, page: m.path }))
  // the sections' 404 pages, longest prefix first (written by the build, also without notFoundPages)
  let notFoundPages: ResolvedNotFoundPage[] = []
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(options.directory, ".cache", "not-found-pages.json"), "utf8"),
    )
    if (manifest?.version === 1 && Array.isArray(manifest.pages)) notFoundPages = manifest.pages
  } catch {}
  const server = http.createServer((req, res) => {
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
    servePublic(req, res, () => {
      // client-only routes: serve the HTML of the page owning the matchPath
      // (decoded, like develop and the browser: matchPaths are decoded paths, e.g. the original
      // path of a page whose path was too long for a file name)
      let matched: any = null
      try {
        if (matchRoutes.length) matched = pick(matchRoutes, decodeURIComponent(url.split("?")[0]!))
      } catch {} // (a malformed %-escape is no route)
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
      const lookup = notFoundLookupPath(url)
      const file = [
        ...matchNotFoundEntries(notFoundPages, lookup).map((e) => path.join(publicDir, e.file)),
        notFound,
      ].find((f) => fs.existsSync(f))
      if (file) {
        res.setHeader("Content-Type", "text/html; charset=utf-8")
        fs.createReadStream(file).pipe(res)
      } else res.end("Not found")
    })
  })
  await new Promise<void>((resolve) => server.listen(options.port, options.host, resolve))
  reporter.info(
    `You can now view your site in the browser running on http://${options.host}:${options.port}${prefix}/`,
  )
  return server
}
