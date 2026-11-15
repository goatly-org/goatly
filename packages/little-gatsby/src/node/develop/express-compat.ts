import type { IncomingMessage, ServerResponse } from "node:http"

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

function enhance(req: any, res: any) {
  if (res.__lgEnhanced) return
  res.__lgEnhanced = true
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
    throw new Error("app.listen() is not supported in little-gatsby's dev server")
  }
  return app
}
