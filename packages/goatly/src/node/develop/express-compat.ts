import fs from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { lookup as mimeLookup } from "mrmime"

export type Next = (err?: unknown) => void
export type Middleware = (req: any, res: any, next: Next) => void | Promise<void>

function compilePath(path: string | RegExp): (pathname: string) => Record<string, string> | null {
  if (path instanceof RegExp) return (p) => (path.test(p) ? {} : null)
  const keys: string[] = []
  const pattern = path
    .replace(/\/$/, "")
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\(|\\\)/g, "")
    .replace(/:(\w+)/g, (_m, key) => {
      keys.push(key)
      return "([^/]+)"
    })
    .replace(/\*/g, ".*")
  const re = new RegExp(`^${pattern}/?$`)
  return (p) => {
    const m = re.exec(p)
    if (!m) return null
    const params: Record<string, string> = {}
    keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)))
    return params
  }
}

export interface SendFileOptions {
  root?: string
  headers?: Record<string, string>
  /** "allow" serves dotfiles, "deny" answers 403, "ignore" (default) answers 404 */
  dotfiles?: "allow" | "deny" | "ignore"
}

function httpError(status: number, message: string, code?: string) {
  return Object.assign(new Error(message), { status, statusCode: status, code })
}

/** a `..` segment (the check of the `send` package behind Express' `res.sendFile`) */
const UP_PATH_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/

/**
 * Express 4 `res.sendFile` semantics (the `send` package): an absolute path, or one relative to
 * `root`. The path is used as given – like Express, it is not URL-decoded, so `%2F` or `%2e` stay
 * part of the file name. `..` segments are rejected (403) with or without `root`, and the
 * `dotfiles` option applies to every segment (below `root`), not only to the file name.
 */
async function sendFile(req: any, res: any, file: string, options: SendFileOptions) {
  if (typeof file !== "string") throw new TypeError("path argument is required to res.sendFile")
  if (file.includes("\0")) throw httpError(400, "Bad Request")
  let full: string
  let segments: string[]
  if (options.root) {
    const relative = path.normalize(`.${path.sep}${file}`)
    if (UP_PATH_RE.test(relative)) throw httpError(403, "Forbidden")
    segments = relative.split(path.sep)
    full = path.join(path.resolve(options.root), relative)
  } else {
    if (!path.isAbsolute(file))
      throw new TypeError("path must be absolute or specify root to res.sendFile")
    if (UP_PATH_RE.test(file)) throw httpError(403, "Forbidden")
    segments = path.normalize(file).split(path.sep)
    full = path.resolve(file)
  }
  // (without the option, `send` only ignores a file whose own name starts with a dot: a dot
  // directory in the path, e.g. a site in ~/.projects/site, is allowed)
  const dotted = segments.some((s) => s.length > 1 && s.startsWith("."))
  const access =
    options.dotfiles ?? (segments[segments.length - 1]?.startsWith(".") ? "ignore" : "allow")
  if (dotted && access !== "allow")
    throw access === "deny"
      ? httpError(403, "Forbidden")
      : httpError(404, `ENOENT: no such file or directory, stat '${full}'`, "ENOENT")
  let stat: fs.Stats
  try {
    stat = await fs.promises.stat(full)
  } catch (e: any) {
    throw httpError(404, e.message, e.code)
  }
  if (!stat.isFile()) throw httpError(404, `EISDIR: not a file, '${full}'`, "EISDIR")
  if (!res.getHeader("Content-Type"))
    res.setHeader("Content-Type", mimeLookup(full) ?? "application/octet-stream")
  for (const [k, v] of Object.entries(options.headers ?? {})) res.setHeader(k, v)
  res.setHeader("Content-Length", stat.size)
  res.setHeader("Last-Modified", stat.mtime.toUTCString())
  if (req.method === "HEAD") {
    res.end()
    return
  }
  await pipeline(fs.createReadStream(full), res)
}

function enhance(req: any, res: any) {
  if (res.__goatlyEnhanced) return
  res.__goatlyEnhanced = true
  const url = new URL(req.url ?? "/", "http://localhost")
  req.path = url.pathname
  req.query = Object.fromEntries(url.searchParams)
  req.originalUrl ??= req.url
  req.get = (name: string) => req.headers[name.toLowerCase()]
  req.header = req.get
  res.status = (code: number) => {
    res.statusCode = code
    return res
  }
  res.set = res.header = (name: string | Record<string, string>, value?: string) => {
    if (typeof name === "object") for (const [k, v] of Object.entries(name)) res.setHeader(k, v)
    else res.setHeader(name, value)
    return res
  }
  res.type = (type: string) => {
    res.setHeader(
      "Content-Type",
      type.includes("/")
        ? type
        : type === "html"
          ? "text/html; charset=utf-8"
          : type === "json"
            ? "application/json"
            : "text/plain",
    )
    return res
  }
  res.send = (body: unknown) => {
    if (body === undefined || body === null) {
      res.end()
      return res
    }
    if (typeof body === "object" && !Buffer.isBuffer(body)) return res.json(body)
    if (!res.getHeader("Content-Type"))
      res.setHeader(
        "Content-Type",
        typeof body === "string" ? "text/html; charset=utf-8" : "application/octet-stream",
      )
    res.end(body)
    return res
  }
  res.json = (body: unknown) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8")
    res.end(JSON.stringify(body))
    return res
  }
  res.sendStatus = (code: number) => {
    res.statusCode = code
    res.end(String(code))
    return res
  }
  res.sendFile = (
    file: string,
    optionsOrCallback?: SendFileOptions | ((err?: Error) => void),
    maybeCallback?: (err?: Error) => void,
  ) => {
    const options = (typeof optionsOrCallback === "object" && optionsOrCallback) || {}
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback
    void sendFile(req, res, file, options).then(
      () => callback?.(),
      (err: Error & { status?: number }) => {
        if (callback) return callback(err)
        if (res.headersSent) return res.end()
        res.statusCode = err.status ?? 500
        res.end(err.status === 404 ? "Not found" : String(err.message))
      },
    )
    return res
  }
  res.redirect = (statusOrUrl: number | string, maybeUrl?: string) => {
    const status = typeof statusOrUrl === "number" ? statusOrUrl : 302
    const location = typeof statusOrUrl === "string" ? statusOrUrl : maybeUrl!
    res.statusCode = status
    res.setHeader("Location", location)
    res.end()
    return res
  }
}

function runHandlers(handlers: Middleware[], req: any, res: any, done: Next) {
  let i = 0
  const next: Next = (err) => {
    if (err) return done(err)
    const handler = handlers[i++]
    if (!handler) return done()
    try {
      const r = handler(req, res, next)
      if (r && typeof (r as Promise<void>).catch === "function") (r as Promise<void>).catch(done)
    } catch (e) {
      done(e)
    }
  }
  next()
}

/**
 * A minimal Express compatible app (`app.use/get/post/...`, `res.send/json/status`) so
 * `onCreateDevServer({ app })` and `developMiddleware(app)` work without Express.
 */
export function createApp() {
  const stack: Middleware[] = []
  const app: any = (req: IncomingMessage, res: ServerResponse, out?: Next) => {
    enhance(req, res)
    runHandlers(stack, req, res, (err) => {
      if (out) return out(err)
      if (err) {
        res.statusCode = 500
        res.end(String((err as Error)?.stack ?? err))
      } else {
        res.statusCode = 404
        res.end("Not found")
      }
    })
  }
  app.use = (pathOrHandler: string | RegExp | Middleware, ...handlers: Middleware[]) => {
    if (typeof pathOrHandler === "function") {
      stack.push(pathOrHandler, ...handlers)
      return app
    }
    const prefix = pathOrHandler
    stack.push((req, res, next) => {
      const pathname = (req.url ?? "/").split("?")[0]
      const matches =
        typeof prefix === "string"
          ? pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)
          : prefix.test(pathname)
      if (!matches) return next()
      runHandlers(handlers, req, res, next)
    })
    return app
  }
  for (const method of ["get", "post", "put", "delete", "patch", "options", "head", "all"]) {
    app[method] = (path: string | RegExp, ...handlers: Middleware[]) => {
      const match = compilePath(path)
      stack.push((req, res, next) => {
        if (method !== "all" && req.method?.toLowerCase() !== method) return next()
        const params = match((req.url ?? "/").split("?")[0])
        if (!params) return next()
        req.params = params
        runHandlers(handlers, req, res, next)
      })
      return app
    }
  }
  app.listen = () => {
    throw new Error("app.listen() is not supported in goatly's dev server")
  }
  return app
}
