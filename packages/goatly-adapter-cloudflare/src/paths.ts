import type { RoutesManifest } from "gatsby"

export type StaticRoute = Extract<RoutesManifest[number], { type: "static" }>

/** a path as Cloudflare compares it: percent-encoded like the path of a request */
export const encodePath = (p: string) =>
  /^[\w\-./~*:]*$/.test(p) ? p : new URL(`https://site${p}`).pathname

/** whether Cloudflare takes a path for a pattern */
export const isPattern = (p: string) => /\*|:[A-Za-z]/.test(p)

/** the path of a file in public/, with the prefix of the site */
const pathOfFile = (filePath: string, prefix: string) =>
  encodePath(
    `${prefix}/${filePath.replace(/^public\//, "").replace(/[%?#]/g, (c) => encodeURIComponent(c))}`,
  )

/**
 * The URLs of a file, the one that Cloudflare serves it at first. It redirects the others to that
 * one: `/about` and `/about/index.html` to `/about/`, or to `/about` with "drop-trailing-slash".
 */
export function urlsOf(filePath: string, prefix: string, dropSlash: boolean): string[] {
  const file = pathOfFile(filePath, prefix)
  if (file.endsWith("/index.html")) {
    const slash = file.slice(0, -"index.html".length)
    const bare = slash.slice(0, -1)
    return !bare ? [slash] : dropSlash ? [bare, slash] : [slash, bare]
  }
  return file.endsWith(".html") ? [file.slice(0, -".html".length), file] : [file]
}

/**
 * A pattern of Gatsby as Cloudflare takes it: one wildcard, at the end (goatly ignores what comes
 * after it), and names of letters, digits, and underscores.
 */
export function toPattern(p: string): string {
  let index = 0
  const wildcard = p.indexOf("*")
  return encodePath(
    (wildcard === -1 ? p : p.slice(0, wildcard + 1)).replace(/:([^/]+)/g, (param, name: string) =>
      /^[A-Za-z]\w*$/.test(name) ? param : `:param${index++}`,
    ),
  )
}

/** the regular expression Cloudflare makes of a pattern */
export const patternToRegExp = (pattern: string) =>
  new RegExp(
    `^${pattern
      .replace(/[-/\\^$+?.()|[\]{}]/g, "\\$&")
      .replace(/:[A-Za-z]\w*/g, "[^/]+")
      .replaceAll("*", ".*")}$`,
  )
