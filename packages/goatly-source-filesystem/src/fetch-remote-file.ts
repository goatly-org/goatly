import fs from "node:fs"
import path from "node:path"
import { createContentDigest } from "gatsby/utils"
import type { Cache } from "./file-node"
import { semaphore } from "./limit"
import { createFilePath, getRemoteFileExtension, getRemoteFileName } from "./remote-file-names"

/**
 * Downloads a file to the cache directory, as gatsby-core-utils 4's `fetchRemoteFile` does for
 * gatsby-source-filesystem's createRemoteFileNode, with `fetch` instead of got: the same paths, the
 * same retries and limits (the same environment variables), and the file's ETag kept, so that the
 * next build asks the server whether it changed (`If-None-Match`) instead of downloading it again.
 */

export interface RemoteFileCache extends Cache {
  /** where the files are written: `<directory>/<MD5 of the URL>/<name><ext>` */
  directory: string
}

export interface FetchRemoteFileArgs {
  url: string
  cache: RemoteFileCache
  /** basic authentication */
  auth?: { htaccess_user?: string; htaccess_pass?: string }
  httpHeaders?: Record<string, string>
  /** the extension (`.jpg`), default: the URL's, else the one the content tells */
  ext?: string | null
  /** the file name without extension, default: the URL's */
  name?: string | null
}

/** (an invalid value: the default) */
const envInt = (name: string, fallback: number) => {
  const value = Number.parseInt(process.env[name] ?? ``, 10)
  return Number.isNaN(value) ? fallback : value
}

interface Limits {
  /** downloads at the same time */
  concurrent: number
  /** attempts when no data comes for `stallTimeout` ms */
  stallRetries: number
  stallTimeout: number
  /** ms until the server answers (0: no limit) */
  connectionTimeout: number
  /** attempts when the server fails (429, 5xx), the network fails or the file comes incomplete */
  incompleteRetries: number
  /** ms before the second attempt (twice that before the third, ...) */
  backoff: number
}

export const limitsFromEnv = (): Limits => {
  const concurrent = envInt(`GATSBY_CONCURRENT_DOWNLOAD`, 50)
  return {
    concurrent: concurrent > 0 ? concurrent : 50,
    stallRetries: envInt(`GATSBY_STALL_RETRY_LIMIT`, 3),
    stallTimeout: envInt(`GATSBY_STALL_TIMEOUT`, 30_000),
    connectionTimeout: envInt(`GATSBY_CONNECTION_TIMEOUT`, 30_000),
    incompleteRetries: envInt(`GATSBY_INCOMPLETE_RETRY_LIMIT`, 3),
    // (gatsby-core-utils waits none in its tests)
    backoff: process.env.NODE_ENV === `test` ? 0 : 1000,
  }
}

/** what is kept of a download for the next builds, in the cache: by URL */
interface RemoteFileInfo {
  etag?: string
}
const infoKey = (url: string) => `remote-file-info-${url}`

class DownloadError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly response?: Response,
  ) {
    super(message)
  }
}

/** an error's code: Node's (`ECONNREFUSED`), also when `fetch` wraps it in its `cause` */
function errorCode(error: unknown): string | undefined {
  for (let e: any = error; e; e = e.cause) if (typeof e.code === `string`) return e.code
  return undefined
}

/** got 11's codes for Node's fetch's (undici's) */
const UNDICI_CODES: Record<string, string> = {
  UND_ERR_SOCKET: `ECONNRESET`,
  UND_ERR_CLOSED: `ECONNRESET`,
  UND_ERR_CONNECT_TIMEOUT: `ETIMEDOUT`,
  UND_ERR_HEADERS_TIMEOUT: `ETIMEDOUT`,
  UND_ERR_BODY_TIMEOUT: `ETIMEDOUT`,
}

/**
 * A failed request as got 11 reports it: the network's reason (not `fetch failed`) and its code,
 * `ERR_GOT_REQUEST_ERROR` if it has none
 */
function failure(error: unknown): DownloadError {
  if (error instanceof DownloadError) return error
  let reason: any = error
  while (reason?.cause && typeof reason.code !== `string`) reason = reason.cause
  const code = errorCode(error)
  return new DownloadError(
    reason?.message ?? String(error),
    code ? (UNDICI_CODES[code] ?? code) : `ERR_GOT_REQUEST_ERROR`,
  )
}

/** the failures that gatsby-core-utils tries again: got's HTTP errors (all) and these */
const RETRIED = new Set([
  `ETIMEDOUT`,
  `ECONNRESET`,
  `EADDRINUSE`,
  `ECONNREFUSED`,
  `EPIPE`,
  `ENOTFOUND`,
  `ENETUNREACH`,
  `EAI_AGAIN`,
  `ERR_NON_2XX_3XX_RESPONSE`,
  `ERR_GOT_REQUEST_ERROR`,
])

/** got 11's redirects: the statuses it follows (with a Location), at most 10 times */
const REDIRECTS = new Set([300, 301, 302, 303, 304, 307, 308])
const MAX_REDIRECTS = 10

/** headers that Node's fetch refuses to send (got sends them) */
const UNSENDABLE = [`keep-alive`, `expect`, `upgrade`, `transfer-encoding`]

const withoutHeaders = (headers: Record<string, string>, names: string[]) =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => !names.includes(name.toLowerCase())),
  )

/** a request: the URL without credentials (fetch can't take them), and theirs, for a header */
interface Target {
  url: URL
  headers: Record<string, string>
  /** a basic `Authorization` from `auth` or the URL's credentials, sent unless `headers` has one */
  authorization?: string
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const exists = (file: string) =>
  fs.promises.access(file).then(
    () => true,
    () => false,
  )

/**
 * A rename that replaces `to`, tried again while Windows has it open: the policy of goatly's
 * fs-retry `rename` (src/node/utils/fs-retry.ts), which this package cannot import.
 */
async function replaceFile(from: string, to: string) {
  for (let delay = 5, waited = 0; ; delay = Math.min(delay * 2, 200)) {
    try {
      return await fs.promises.rename(from, to)
    } catch (error) {
      const code = errorCode(error)
      const transient = code === `EPERM` || code === `EACCES` || code === `EBUSY`
      if (process.platform !== `win32` || !transient || waited >= 1500) throw error
      await sleep(delay)
      waited += delay
    }
  }
}

/** the response to `target`, after got 11's redirects (credentials only for the same host) */
async function fetchFollowing(target: Target, signal: AbortSignal): Promise<Response> {
  let { url, headers, authorization } = target
  for (let redirects = 0; ; redirects++) {
    // (Node's http module's error, which got 11 gives)
    if (url.protocol !== `http:` && url.protocol !== `https:`)
      throw new DownloadError(
        `Protocol "${url.protocol}" not supported. Expected "http:"`,
        `ERR_INVALID_PROTOCOL`,
      )
    const sent = withoutHeaders(headers, UNSENDABLE)
    if (authorization && !Object.keys(sent).some((name) => name.toLowerCase() === `authorization`))
      sent.Authorization = authorization
    let response: Response
    try {
      response = await fetch(url, { headers: sent, signal, redirect: `manual` })
    } catch (error) {
      throw failure(error)
    }
    const location = response.headers.get(`location`)
    if (!REDIRECTS.has(response.status) || !location) return response
    await response.body?.cancel().catch(() => {})
    if (redirects >= MAX_REDIRECTS)
      throw new DownloadError(
        `Redirected ${MAX_REDIRECTS} times. Aborting.`,
        `ERR_TOO_MANY_REDIRECTS`,
        response,
      )
    let next: URL
    try {
      next = new URL(location, url)
    } catch (error) {
      throw failure(error)
    }
    if (next.hostname !== url.hostname || next.port !== url.port) {
      headers = withoutHeaders(headers, [`host`, `cookie`, `authorization`])
      authorization = undefined
    }
    next.username = next.password = ``
    url = next
  }
}

/**
 * One request of the target into `tmp`: the response's status and ETag. Throws a DownloadError:
 * an HTTP error, a failed request, a timeout, a stall, an incomplete body.
 */
async function requestOnce(
  target: Target,
  tmp: string,
  limits: Limits,
): Promise<{ status: number; etag: string | null }> {
  const controller = new AbortController()
  const abort = (error: DownloadError) => () => controller.abort(error)
  // (an abort makes fetch and the body throw its reason: the timeout or the stall)
  const connection =
    limits.connectionTimeout > 0
      ? setTimeout(
          abort(new DownloadError(`Timeout awaiting the response`, `ETIMEDOUT`)),
          limits.connectionTimeout,
        )
      : undefined
  let stall: NodeJS.Timeout | undefined
  try {
    const response = await fetchFollowing(target, controller.signal)
    clearTimeout(connection)
    // (got 11 follows the redirects: other statuses than 2xx and 304 are errors)
    if (!response.ok && response.status !== 304) {
      await response.body?.cancel().catch(() => {})
      throw new DownloadError(
        `Response code ${response.status} (${response.statusText})`,
        `ERR_NON_2XX_3XX_RESPONSE`,
        response,
      )
    }
    // (no data for this long: tried again)
    stall = setTimeout(abort(new DownloadError(`stalled`, `STALLED`)), limits.stallTimeout)
    const file = await fs.promises.open(tmp, `w`)
    let written = 0
    try {
      for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
        stall.refresh()
        await file.write(chunk)
        written += chunk.byteLength
      }
    } catch (error) {
      // (the connection ended before the body did, or it stalled)
      throw failure(error)
    } finally {
      await file.close()
    }
    // fewer bytes than announced (a body that is not compressed; a 304 may tell the length of the
    // file it has no body of)
    const length = Number(response.headers.get(`content-length`))
    const encoding = response.headers.get(`content-encoding`)
    const identity = !encoding || encoding === `identity`
    if (response.status === 200 && identity && length > 0 && written < length)
      throw new DownloadError(`incomplete`, `INCOMPLETE`)
    return { status: response.status, etag: response.headers.get(`etag`) }
  } finally {
    clearTimeout(connection)
    clearTimeout(stall)
  }
}

/**
 * Requests the target into `tmp`, with gatsby-core-utils' retries: the response's status and ETag.
 * `url`: the URL in messages (without its credentials).
 */
async function request(
  url: string,
  target: Target,
  tmp: string,
  limits: Limits,
): Promise<{ status: number; etag: string | null }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await requestOnce(target, tmp, limits)
    } catch (error) {
      await fs.promises.rm(tmp, { force: true })
      // gatsby-core-utils tries again all HTTP errors (got's ERR_NON_2XX_3XX_RESPONSE), some
      // network errors and requests that failed otherwise (ERR_GOT_REQUEST_ERROR): those after a
      // while; a stalled or incomplete download at once. Other errors are thrown as they are.
      if (!(error instanceof DownloadError) || error.code === undefined) throw error
      const bodyFailed = error.code === `STALLED` || error.code === `INCOMPLETE`
      if (!bodyFailed && !RETRIED.has(error.code)) throw error
      const attempts = error.code === `STALLED` ? limits.stallRetries : limits.incompleteRetries
      if (attempt < attempts) {
        if (!bodyFailed) await sleep(limits.backoff * attempt)
        continue
      }
      if (bodyFailed)
        throw new DownloadError(`Failed to download ${url} after ${attempts} attempts`)
      const { response } = error
      const details = {
        attempt,
        method: `GET`,
        errorCode: error.code,
        responseStatusCode: response?.status,
        responseStatusMessage: response?.statusText,
        // (not the Authorization made from credentials, as got's)
        requestHeaders: target.headers,
        responseHeaders: response && Object.fromEntries(response.headers),
      }
      error.message = [
        `Unable to fetch:`,
        url,
        `---`,
        `Reason: ${error.message}`,
        `---`,
        `Fetch details:`,
        JSON.stringify(details, null, 2),
        `---`,
      ].join(`\n`)
      throw error
    }
  }
}

/** (a credential with a malformed escape: as it is) */
const decode = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

async function download(
  { url, cache, auth, httpHeaders, ext, name }: FetchRemoteFileArgs,
  limits: Limits,
): Promise<string> {
  if (!cache) throw new Error(`You must specify either a cache or a directory`)
  const digest = createContentDigest(url)
  const directory = path.join(cache.directory, digest)
  name ||= getRemoteFileName(url)
  ext ||= getRemoteFileExtension(url)

  // credentials: `auth`'s, else the URL's (got's), in a header (not in messages)
  const target: Target = { url: new URL(url), headers: { ...httpHeaders } }
  const user = auth?.htaccess_user || decode(target.url.username)
  const password = auth?.htaccess_pass || decode(target.url.password)
  if (user || password)
    target.authorization = `Basic ${Buffer.from(`${user}:${password}`).toString(`base64`)}`
  if (target.url.username || target.url.password) {
    target.url.username = target.url.password = ``
    url = target.url.href
  }
  await fs.promises.mkdir(directory, { recursive: true })
  // (one of its own: another process may download the same URL)
  const random = `${process.pid}-${Math.random().toString(36).slice(2)}`
  const tmp = createFilePath(cache.directory, `tmp-${digest}-${random}`, ext)
  let filename = createFilePath(directory, name, ext)
  // the file's ETag from an earlier build: the server answers 304 if it did not change (not with a
  // cache that only tells its directory)
  const remembers = typeof cache.get === `function` && typeof cache.set === `function`
  const info = remembers
    ? ((await cache.get(infoKey(url))) as RemoteFileInfo | undefined)
    : undefined
  if (info?.etag && (await exists(filename))) target.headers[`If-None-Match`] = info.etag

  const response = await request(url, target, tmp, limits)
  if (response.status === 200) {
    if (!ext) {
      // the extension that the content tells (file-type, as gatsby-core-utils)
      const { fileTypeFromFile } = await import(`file-type/node`)
      const type = await fileTypeFromFile(tmp)
      if (type) {
        ext = `.${type.ext}`
        filename += ext
      }
    }
    await replaceFile(tmp, filename)
    if (remembers) await cache.set(infoKey(url), response.etag ? { etag: response.etag } : {})
  } else await fs.promises.rm(tmp, { force: true })
  return filename
}

/**
 * A downloader with its limits: `GATSBY_CONCURRENT_DOWNLOAD` downloads at the same time.
 * createRemoteFileNode uses one for the process (and downloads a URL once per process).
 */
export function createFetcher(
  limits: Limits = limitsFromEnv(),
): (args: FetchRemoteFileArgs) => Promise<string> {
  const limit = semaphore(limits.concurrent)
  return (args) => limit(() => download(args, limits))
}
