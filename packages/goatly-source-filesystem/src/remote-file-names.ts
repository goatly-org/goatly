import crypto from "node:crypto"
import path from "node:path"

/**
 * The file names of downloaded files and buffers, as gatsby-core-utils 4 makes them
 * (`filename-utils`), and the URL check of gatsby-source-filesystem's createRemoteFileNode
 * (valid-url 1's `isWebUri`).
 */

/**
 * The path of a URL (`/` when it has none), as Node's legacy `url.parse` gives it for the URLs that
 * pass `isWebUri` (which have none of the characters that it would escape).
 */
function urlPath(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(url)
  return match?.[1] || `/`
}

/** the extension of the file a URL names (`.jpg`), or "" */
export const getRemoteFileExtension = (url: string) => path.posix.parse(urlPath(url)).ext

/** the name of the file a URL names, without its extension, decoded */
export const getRemoteFileName = (url: string) =>
  decodeURIComponent(path.posix.parse(urlPath(url)).name)

const createFileHash = (input: string, length = 8) =>
  crypto.createHash(`sha1`).update(input).digest(`hex`).substring(0, length)

const filenamePurgeRegex = /:|\/|\*|\?|"|<|>|\||\\/g

/** `directory/filename+ext`, with the characters that file systems forbid replaced by `-` */
export function createFilePath(directory: string, filename: string, ext: unknown): string {
  directory = decodeURIComponent(directory)
  filename = decodeURIComponent(filename)
  const purgedFileName = filename.replace(filenamePurgeRegex, `-`)
  if (purgedFileName !== filename)
    return path.join(directory, `${purgedFileName}-${createFileHash(filename)}${ext}`)
  return path.join(directory, `${filename}${ext}`)
}

const splitUri = (uri: string) =>
  uri.match(/^(?:([^:/?#]+):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?/)!

/** whether `value` is a URI (RFC 3986's syntax, ASCII only) */
function isUri(value: string): boolean {
  if (!value) return false
  if (/[^a-z0-9:/?#[\]@!$&'()*+,;=.\-_~%]/i.test(value)) return false
  // (percent signs that start no escape)
  if (/%[^0-9a-f]/i.test(value)) return false
  if (/%[0-9a-f](:?[^0-9a-f]|$)/i.test(value)) return false
  const [, scheme, authority, uriPath = ``] = splitUri(value)
  if (!scheme) return false
  if (authority) {
    if (!(uriPath.length === 0 || uriPath.startsWith(`/`))) return false
  } else if (uriPath.startsWith(`//`)) return false
  return /^[a-z][a-z0-9+\-.]*$/.test(scheme.toLowerCase())
}

/** whether `value` is an http or https URL with a host, as valid-url's `isWebUri` tells */
export function isWebUri(value: string): boolean {
  if (typeof value !== `string` || !isUri(value)) return false
  const [, scheme, authority] = splitUri(value)
  return /^https?$/i.test(scheme ?? ``) && !!authority
}
