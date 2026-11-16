import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import type { IncomingMessage, ServerResponse } from "node:http"

/**
 * Partytown support for `<Script strategy="off-main-thread">` (same conventions as Gatsby):
 *
 * - the Partytown library is served from `<pathPrefix>/~partytown/`
 * - off-main-thread scripts with an absolute `src` load through
 *   `<pathPrefix>/__third-party-proxy?url=<encodeURIComponent(src)>`, which only proxies URLs
 *   listed in `partytownProxiedURLs` (Partytown fetches scripts from a web worker, so third-party
 *   hosts would otherwise need CORS headers). Like Gatsby (and the status 200 redirects it creates
 *   for hosting providers) URLs have to match exactly.
 *
 * Uses `@qwik.dev/partytown`, the maintained successor of `@builder.io/partytown`.
 */

export const PARTYTOWN_LIB_DIR = "~partytown"
export const THIRD_PARTY_PROXY_PATH = "/__third-party-proxy"

const MAX_REDIRECTS = 5
const TIMEOUT_MS = 30_000
/** third-party scripts larger than this are not proxied */
const MAX_BODY_BYTES = 16 * 1024 * 1024
/** request headers forwarded to the third party (never cookies/authorization of our origin) */
const FORWARD_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "user-agent",
  "if-none-match",
  "if-modified-since",
]
/** response headers passed back to the browser */
const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "etag",
  "last-modified",
  "expires",
  "vary",
  "content-language",
]

/** Absolute path of the Partytown `lib` directory (dev server). */
export async function partytownLibDir(): Promise<string> {
  const { libDirPath } = await import("@qwik.dev/partytown/utils")
  return libDirPath()
}

/** Version of the Partytown library (part of the renderer hash: the snippet is inlined). */
export function partytownVersion(): string {
  try {
    return createRequire(import.meta.url)("@qwik.dev/partytown/package.json").version
  } catch {
    return "unknown"
  }
}

/**
 * Copies the Partytown library to `public/~partytown` when it is used and removes the copy of a
 * previous build when it is not anymore (`copiedBefore`; never files a site put there itself,
 * e.g. from `static/~partytown`). Returns whether the library was copied.
 */
export async function syncPartytownLib(
  publicDir: string,
  used: boolean,
  copiedBefore = false,
): Promise<boolean> {
  const dest = path.join(publicDir, PARTYTOWN_LIB_DIR)
  if (!used) {
    if (copiedBefore) await fs.promises.rm(dest, { recursive: true, force: true })
    return false
  }
  const { copyLibFiles } = await import("@qwik.dev/partytown/utils")
  await copyLibFiles(dest, { debugDir: false })
  return true
}

function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    if (url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

/** valid configured URLs: normalized href → the URL as configured */
function allowList(allowed: readonly unknown[]): Map<string, string> {
  const list = new Map<string, string>()
  for (const entry of allowed) {
    const url = parseHttpUrl(entry)
    if (url && !list.has(url.href)) list.set(url.href, entry as string)
  }
  return list
}

/**
 * Whether `target` may be proxied: it has to be one of the configured `partytownProxiedURLs`
 * (compared after URL normalization).
 */
export function isProxiedUrlAllowed(target: string, allowed: readonly unknown[]): boolean {
  const url = parseHttpUrl(target)
  return !!url && allowList(allowed).has(url.href)
}

/** The URL an off-main-thread script with the given (absolute) `src` is loaded from. */
export function proxiedScriptUrl(src: string, basePath = ""): string {
  return `${basePath}${THIRD_PARTY_PROXY_PATH}?url=${encodeURIComponent(src)}`
}

function sendText(res: ServerResponse, status: number, text: string) {
  res.statusCode = status
  res.setHeader("Content-Type", "text/plain; charset=utf-8")
  res.setHeader("Cache-Control", "no-store")
  res.end(text)
}

/**
 * Handles `<basePath>/__third-party-proxy?url=…` requests. Returns `false` when the request is
 * not a proxy request (so the caller continues with its other handlers).
 */
export async function handlePartytownProxy(
  req: IncomingMessage,
  res: ServerResponse,
  allowed: readonly unknown[],
  basePath = "",
): Promise<boolean> {
  const rawUrl = req.url ?? "/"
  const queryIndex = rawUrl.indexOf("?")
  const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex)
  const proxyPath = `${basePath}${THIRD_PARTY_PROXY_PATH}`
  if (pathname !== proxyPath && pathname !== `${proxyPath}/`) return false

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD")
    sendText(res, 405, "Method not allowed")
    return true
  }
  const target = new URLSearchParams(queryIndex === -1 ? "" : rawUrl.slice(queryIndex + 1)).get(
    "url",
  )
  if (!target) {
    sendText(res, 400, `Missing "url" query parameter`)
    return true
  }
  if (!isProxiedUrlAllowed(target, allowed)) {
    sendText(
      res,
      403,
      `"${target}" is not allowed to be proxied. Add it to "partytownProxiedURLs" in your gatsby-config.`,
    )
    return true
  }

  const headers: Record<string, string> = {}
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = req.headers[name]
    if (typeof value === "string") headers[name] = value
  }

  try {
    let current = parseHttpUrl(target)!.href
    let response: Response
    for (let hop = 0; ; hop++) {
      response = await fetch(current, {
        method: req.method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      const location = response.headers.get("location")
      if (response.status < 300 || response.status >= 400 || response.status === 304 || !location)
        break
      const next = new URL(location, current).href
      // redirects to other allowed URLs are followed here – any other redirect is passed to the
      // browser (it fetches the target itself, which then needs CORS headers): never fetch
      // URLs that are not configured on the server
      if (hop >= MAX_REDIRECTS || !isProxiedUrlAllowed(next, allowed)) {
        res.statusCode = response.status
        res.setHeader("Location", next)
        res.setHeader("Cache-Control", "no-store")
        res.end()
        return true
      }
      current = next
    }
    res.statusCode = response.status
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const value = response.headers.get(name)
      if (value) res.setHeader(name, value)
    }
    res.setHeader("X-Content-Type-Options", "nosniff")
    if (req.method === "HEAD" || response.status === 304) {
      res.end()
      return true
    }
    // (fetch already decoded any content-encoding)
    const body = await readLimited(response, MAX_BODY_BYTES)
    if (!body) {
      for (const name of FORWARD_RESPONSE_HEADERS) res.removeHeader(name)
      sendText(res, 502, `"${target}" is larger than ${MAX_BODY_BYTES} bytes`)
      return true
    }
    res.setHeader("Content-Length", body.length)
    res.end(body)
  } catch (e) {
    if (!res.headersSent)
      sendText(res, 502, `Could not fetch "${target}": ${(e as Error)?.message ?? e}`)
    else res.end()
  }
  return true
}

/** Reads a response body – `null` when it exceeds `limit` bytes. */
async function readLimited(response: Response, limit: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length"))
  if (declared > limit) {
    await response.body?.cancel()
    return null
  }
  if (!response.body) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/**
 * Source of Partytown's `resolveUrl` config function: proxies scripts that third-party scripts
 * load themselves inside the worker when they are allowed. Partytown passes config functions to
 * its worker as source code (`new Function`), so the function is self-contained. The proxy URL
 * uses the URL as configured, so it matches the redirects created for hosting providers.
 */
export function partytownResolveUrlSource(
  basePath: string,
  proxiedURLs: readonly unknown[],
): string | undefined {
  const allowed = allowList(proxiedURLs)
  if (!allowed.size) return undefined
  return `function (url, location, type) {
  if (type !== "script" || url.origin === location.origin) return
  var allowed = ${JSON.stringify(Object.fromEntries(allowed))}
  if (!Object.prototype.hasOwnProperty.call(allowed, url.href)) return
  return new URL(${JSON.stringify(`${basePath}${THIRD_PARTY_PROXY_PATH}?url=`)} + encodeURIComponent(allowed[url.href]), location.origin)
}`
}

export interface PartytownSnippetOptions {
  /** path prefix of the site (`""` without `--prefix-paths`) */
  basePath: string
  /** `partytownProxiedURLs` from the site config */
  proxiedURLs: readonly unknown[]
}

/**
 * Creates the inline Partytown snippet factory used during server rendering (`forward` differs
 * per page). Besides the `lib` location it configures `resolveUrl`, so scripts that third-party
 * scripts load themselves inside the worker are proxied too when they are allowed.
 */
export async function createPartytownSnippet(
  options: PartytownSnippetOptions,
): Promise<(forward: string[]) => string> {
  const { partytownSnippet } = await import("@qwik.dev/partytown/integration")
  const config: Record<string, unknown> = { lib: `${options.basePath}/${PARTYTOWN_LIB_DIR}/` }
  const resolveUrl = partytownResolveUrlSource(options.basePath, options.proxiedURLs)
  if (resolveUrl) config.resolveUrl = resolveUrl
  const cache = new Map<string, string>()
  return (forward) => {
    const key = forward.join("\0")
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    // config values (inside JS strings) must neither end the inline <script> nor switch the HTML
    // parser into a script data escape state ("<!--", "<script")
    const snippet = partytownSnippet({ ...config, forward } as any).replace(
      /<(\/?script|!--)/gi,
      "<\\$1",
    )
    cache.set(key, snippet)
    return snippet
  }
}

/**
 * Redirect entries (`createRedirect`) for every proxied URL, so hosting adapters that turn
 * Gatsby redirects into rewrites can serve the proxy in production (Gatsby does the same).
 */
export function partytownRedirects(allowed: readonly unknown[]) {
  return [...allowList(allowed).values()].map((url) => ({
    fromPath: proxiedScriptUrl(url),
    toPath: url,
    statusCode: 200,
  }))
}
