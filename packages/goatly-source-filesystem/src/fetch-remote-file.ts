import fs from "node:fs"
import path from "node:path"
import { createContentDigest } from "gatsby/utils"
import type { Cache } from "./create-file-node"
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

const envInt = (name: string, fallback: number) => {
  const value = process.env[name]
  return value ? Number.parseInt(value, 10) : fallback
}

interface Limits {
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

/**
 * One request of `url` into `tmp`: the response's status and ETag. Throws a DownloadError for what
 * is tried again: an HTTP error, a failed request, a timeout, a stall, an incomplete body.
 */
async function requestOnce(
  url: string,
  headers: Record<string, string>,
  tmp: string,
  limits: Limits,
): Promise<{ status: number; etag: string | null }> {
  const controller = new AbortController()
  const abort = (error: DownloadError) => () => controller.abort(error)
  // (an abort makes fetch and the body throw its reason: the timeout or the stall)
  const failure = (error: unknown) =>
    error instanceof DownloadError
      ? error
      : new DownloadError((error as Error).message, errorCode(error) ?? `ERR_GOT_REQUEST_ERROR`)
  const connection = setTimeout(
    abort(new DownloadError(`Timeout awaiting the response`, `ETIMEDOUT`)),
    limits.connectionTimeout,
  )
  let stall: NodeJS.Timeout | undefined
  try {
    let response: Response
    try {
      response = await fetch(url, { headers, signal: controller.signal, redirect: `follow` })
    } catch (error) {
      throw failure(error)
    }
    clearTimeout(connection)
    if (response.status >= 400) {
      await response.body?.cancel().catch(() => {})
      throw new DownloadError(
        `Response code ${response.status} (${response.statusText})`,
        `ERR_NON_2XX_3XX_RESPONSE`,
        response.status,
        response.statusText,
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

/** requests `url` into `tmp`, with gatsby-core-utils' retries: the response's status and ETag */
async function request(
  url: string,
  headers: Record<string, string>,
  tmp: string,
  limits: Limits,
): Promise<{ status: number; etag: string | null }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await requestOnce(url, headers, tmp, limits)
    } catch (error) {
      if (!(error instanceof DownloadError)) throw error
      await fs.promises.rm(tmp, { force: true })
      // Every failure is tried again: gatsby-core-utils retries some statuses (429, 5xx) and
      // network errors, and its error codes include got 11's for all HTTP errors and requests
      // that failed otherwise (ERR_NON_2XX_3XX_RESPONSE, ERR_GOT_REQUEST_ERROR). A stalled or
      // incomplete download is tried again at once, the others after a while.
      const bodyFailed = error.code === `STALLED` || error.code === `INCOMPLETE`
      const attempts = error.code === `STALLED` ? limits.stallRetries : limits.incompleteRetries
      if (attempt < attempts) {
        if (!bodyFailed) await sleep(limits.backoff * attempt)
        continue
      }
      if (bodyFailed)
        throw new DownloadError(`Failed to download ${url} after ${attempts} attempts`)
      const details = {
        attempt,
        method: `GET`,
        errorCode: error.code,
        responseStatusCode: error.status,
        responseStatusMessage: error.statusText,
        requestHeaders: headers,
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

async function download(
  { url, cache, auth, httpHeaders, ext, name }: FetchRemoteFileArgs,
  limits: Limits,
): Promise<string> {
  const digest = createContentDigest(url)
  const directory = path.join(cache.directory, digest)
  name ||= getRemoteFileName(url)
  ext ||= getRemoteFileExtension(url)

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
  if (info?.etag && (await exists(filename))) headers[`If-None-Match`] = info.etag

  const response = await request(url, headers, tmp, limits)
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
