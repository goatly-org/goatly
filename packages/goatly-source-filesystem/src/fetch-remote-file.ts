import fs from "node:fs"
import path from "node:path"
import { createContentDigest } from "gatsby/utils"
import type { Cache } from "./create-file-node"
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

const envInt = (name: string, fallback: number) => {
  const value = process.env[name]
  return value ? Number.parseInt(value, 10) : fallback
}

export interface Limits {
  /** downloads at the same time */
  concurrent: number
  /** attempts when no data comes for `stallTimeout` ms */
  stallRetries: number
  stallTimeout: number
  /** ms until the server answers */
  connectionTimeout: number
  /** attempts when the server fails (429, 5xx), the network fails or the file comes incomplete */
  incompleteRetries: number
  /** ms before the second attempt (twice that before the third, ...) */
  backoff: number
}

export const limitsFromEnv = (): Limits => {
  const concurrent = process.env.GATSBY_CONCURRENT_DOWNLOAD
    ? Number.parseInt(process.env.GATSBY_CONCURRENT_DOWNLOAD, 10) || 0
    : 50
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
    readonly status?: number,
    readonly statusText?: string,
  ) {
    super(message)
  }
}

/** an error's code: Node's (`ECONNREFUSED`), also when `fetch` wraps it in its `cause` */
function errorCode(error: unknown): string | undefined {
  for (let e: any = error; e; e = e.cause) if (typeof e.code === `string`) return e.code
  return undefined
}

/** a limit on the tasks that run at the same time */
function semaphore(limit: number) {
  let running = 0
  const waiting: Array<() => void> = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    running++
    try {
      return await task()
    } finally {
      running--
      waiting.shift()?.()
    }
  }
}

/** a rename that replaces `to`, tried again while Windows has it open (like graceful-fs) */
async function replaceFile(from: string, to: string) {
  for (let delay = 5, waited = 0; ; delay = Math.min(delay * 2, 200)) {
    try {
      return await fs.promises.rename(from, to)
    } catch (error) {
      const code = errorCode(error)
      if (code === `EXDEV`) {
        await fs.promises.copyFile(from, to)
        return fs.promises.rm(from, { force: true })
      }
      const transient = code === `EPERM` || code === `EACCES` || code === `EBUSY`
      if (process.platform !== `win32` || !transient || waited >= 1500) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
      waited += delay
    }
  }
}

export interface Fetcher {
  fetchRemoteFile(args: FetchRemoteFileArgs): Promise<string>
}

/**
 * A downloader with its own state: the files downloaded in this process (one request per URL and
 * build), the requests that run, the limits. createRemoteFileNode uses one for the process.
 */
export function createFetcher(limits: Limits = limitsFromEnv()): Fetcher {
  const limit = semaphore(limits.concurrent)
  /** URL → the file downloaded in this process */
  const downloaded = new Map<string, string>()
  /** URL → the download that runs (a URL is downloaded once at a time) */
  const running = new Map<string, Promise<unknown>>()

  /** requests `url` into `tmp`; resolves with the response's status and headers */
  async function request(
    url: string,
    headers: Record<string, string>,
    tmp: string,
    attempt = 1,
  ): Promise<{ status: number; etag: string | null }> {
    const retry = async (error: DownloadError) => {
      await fs.promises.rm(tmp, { force: true })
      if (error.code === `STALLED`) {
        if (attempt < limits.stallRetries) return request(url, headers, tmp, attempt + 1)
        throw new DownloadError(`Failed to download ${url} after ${limits.stallRetries} attempts`)
      }
      if (error.code === `INCOMPLETE`) {
        if (attempt < limits.incompleteRetries) return request(url, headers, tmp, attempt + 1)
        throw new DownloadError(
          `Failed to download ${url} after ${limits.incompleteRetries} attempts`,
        )
      }
      // Every other failure is tried again: gatsby-core-utils retries some statuses (429, 5xx) and
      // network errors, and its error codes include got 11's for all HTTP errors and requests
      // that failed otherwise (ERR_NON_2XX_3XX_RESPONSE, ERR_GOT_REQUEST_ERROR)
      if (attempt < limits.incompleteRetries) {
        await new Promise((resolve) => setTimeout(resolve, limits.backoff * attempt))
        return request(url, headers, tmp, attempt + 1)
      }
      const details = Object.fromEntries(
        Object.entries({
          attempt,
          method: `GET`,
          errorCode: error.code,
          responseStatusCode: error.status,
          responseStatusMessage: error.statusText,
          requestHeaders: headers,
        }).filter(([, value]) => value !== undefined),
      )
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

    const controller = new AbortController()
    let stalled = false
    let timer: NodeJS.Timeout | undefined
    const wait = (ms: number, onTimeout: () => void) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        onTimeout()
        controller.abort()
      }, ms)
    }
    let timedOut = false
    wait(limits.connectionTimeout, () => (timedOut = true))
    let response: Response
    try {
      response = await fetch(url, { headers, signal: controller.signal, redirect: `follow` })
    } catch (error) {
      clearTimeout(timer)
      if (timedOut) return retry(new DownloadError(`Timeout awaiting the response`, `ETIMEDOUT`))
      const code = errorCode(error) ?? `ERR_GOT_REQUEST_ERROR`
      return retry(new DownloadError((error as Error).message, code))
    }
    if (response.status >= 400) {
      clearTimeout(timer)
      await response.body?.cancel().catch(() => {})
      return retry(
        new DownloadError(
          `Response code ${response.status} (${response.statusText})`,
          `ERR_NON_2XX_3XX_RESPONSE`,
          response.status,
          response.statusText,
        ),
      )
    }
    // (no data for this long: tried again)
    wait(limits.stallTimeout, () => (stalled = true))
    const file = await fs.promises.open(tmp, `w`)
    let written = 0
    try {
      if (response.body) {
        for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
          wait(limits.stallTimeout, () => (stalled = true))
          await file.write(chunk)
          written += chunk.byteLength
        }
      }
    } catch (error) {
      clearTimeout(timer)
      await file.close()
      if (stalled) return retry(new DownloadError(`stalled`, `STALLED`))
      // (the connection ended before the body did)
      const code = errorCode(error) ?? `ERR_GOT_REQUEST_ERROR`
      return retry(new DownloadError((error as Error).message, code))
    }
    clearTimeout(timer)
    await file.close()
    // fewer bytes than announced (a body that is not compressed; a 304 may tell the length of the
    // file it has no body of)
    const length = Number(response.headers.get(`content-length`))
    const encoding = response.headers.get(`content-encoding`)
    const identity = !encoding || encoding === `identity`
    if (response.status === 200 && identity && length > 0 && written < length)
      return retry(new DownloadError(`incomplete`, `INCOMPLETE`))
    return { status: response.status, etag: response.headers.get(`etag`) }
  }

  async function download({
    url,
    cache,
    auth = {},
    httpHeaders = {},
    ext,
    name,
  }: FetchRemoteFileArgs): Promise<string> {
    const digest = createContentDigest(url)
    const directory = path.join(cache.directory, digest)
    if (!name) name = getRemoteFileName(url)
    if (!ext) ext = getRemoteFileExtension(url)
    const done = downloaded.get(url)
    if (done) return done

    const headers: Record<string, string> = { ...httpHeaders }
    if (
      (auth?.htaccess_user || auth?.htaccess_pass) &&
      !Object.keys(headers).some((key) => key.toLowerCase() === `authorization`)
    ) {
      const credentials = `${auth.htaccess_user ?? ``}:${auth.htaccess_pass ?? ``}`
      headers.Authorization = `Basic ${Buffer.from(credentials).toString(`base64`)}`
    }
    await fs.promises.mkdir(directory, { recursive: true })
    const tmp = createFilePath(cache.directory, `tmp-${digest}`, ext)
    let filename = createFilePath(directory, name, ext)
    // the file's ETag from an earlier build: the server answers 304 if it did not change
    const info = (await cache.get(infoKey(url))) as RemoteFileInfo | undefined
    if (info?.etag && fs.existsSync(filename)) headers[`If-None-Match`] = info.etag

    const response = await limit(() => request(url, headers, tmp))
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
      await cache.set(infoKey(url), response.etag ? { etag: response.etag } : {})
      downloaded.set(url, filename)
    } else await fs.promises.rm(tmp, { force: true })
    return filename
  }

  return {
    async fetchRemoteFile(args) {
      // (a URL is downloaded once at a time: the next waits for the one that runs)
      const before = running.get(args.url) ?? Promise.resolve()
      const result = before.catch(() => {}).then(() => download(args))
      running.set(args.url, result)
      try {
        return await result
      } finally {
        if (running.get(args.url) === result) running.delete(args.url)
      }
    },
  }
}
