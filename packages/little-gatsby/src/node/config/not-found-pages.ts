import type { NotFoundScope } from "../types"
import { applyTrailingSlashOption, type TrailingSlash } from "../utils/paths"
import { compareNotFoundEntries } from "../../runtime/not-found"

const EXAMPLE = `Example: notFoundPages: ["/de", "/fr"] or { "/de": "/de/404/", "/de-at": "/de/404/" }`

function decode(p: string): string | undefined {
  try {
    return decodeURIComponent(p)
  } catch {
    return undefined
  }
}

const isPattern = (p: string) =>
  /[*?#\s\\]|\/\//.test(p) || p.split("/").some((s) => s.startsWith(":") || s === "." || s === "..")

/**
 * Validates and normalizes the gatsby-config option `notFoundPages` (404 pages per site section):
 * a list of sections (`["/de"]`: the 404 page of /de/… is `/de/404/`) or an object mapping each
 * section to its 404 page (`{ "/de": "/de/nicht-gefunden/" }`). Pure: `serve` loads it too.
 */
export function normalizeNotFoundPagesOption(
  raw: unknown,
  { pathPrefix, trailingSlash }: { pathPrefix: string; trailingSlash: TrailingSlash },
): { scopes: NotFoundScope[]; problems: string[]; warnings: string[] } {
  const scopes: NotFoundScope[] = []
  const problems: string[] = []
  const warnings: string[] = []
  if (raw === undefined || raw === null) return { scopes, problems, warnings }
  let entries: Array<[unknown, unknown]>
  const explicit = !Array.isArray(raw)
  if (Array.isArray(raw)) entries = raw.map((key) => [key, undefined])
  else if (typeof raw === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(raw)))
    entries = Object.entries(raw)
  else {
    problems.push(
      `it must be a list of sections like ["/de", "/fr"] or an object like { "/de": "/de/404/" }, got ${JSON.stringify(raw)}`,
    )
    return { scopes, problems, warnings }
  }
  const seen = new Map<string, string>()
  for (const [key, value] of entries) {
    if (typeof key !== "string" || !key.trim().startsWith("/")) {
      const hint = typeof key === "string" && key.trim() ? ` (did you mean "/${key.trim()}"?)` : ""
      problems.push(`${JSON.stringify(key)}: a section must be a path starting with "/"${hint}`)
      continue
    }
    const decoded = decode(key.trim())
    if (decoded === undefined) {
      problems.push(`${JSON.stringify(key)}: invalid %-escape`)
      continue
    }
    const prefix = decoded.replace(/\/+$/, "")
    const last = prefix.split("/").pop()!
    const parent = prefix.slice(0, -last.length - 1)
    if (!prefix || (!parent && (last === "404" || last === "404.html"))) {
      problems.push(
        `${JSON.stringify(key)}: the 404 page of all other URLs is always src/pages/404 ("/404/", built as "/404.html"); remove this entry`,
      )
      continue
    }
    if (isPattern(prefix)) {
      problems.push(
        `${JSON.stringify(key)}: only plain path prefixes are supported, not patterns; list each section, e.g. "/de", "/fr"`,
      )
      continue
    }
    if (last === "404" || last.endsWith(".html")) {
      problems.push(
        `${JSON.stringify(key)} looks like a 404 page path; list its section ("${parent || "/"}"), or map the section to the page: { ${JSON.stringify(parent || "/de")}: ${JSON.stringify(key)} }`,
      )
      continue
    }
    let page = `${prefix}/404/`
    if (explicit) {
      const decodedPage = typeof value === "string" ? decode(value.trim()) : undefined
      if (
        decodedPage === undefined ||
        !decodedPage.startsWith("/") ||
        /[*?#]/.test(decodedPage) ||
        decodedPage.split("/").some((s) => s.startsWith(":"))
      ) {
        problems.push(
          `${JSON.stringify(key)}: the 404 page must be a page path starting with "/" (no "?", "#", "*" or ":param"), got ${JSON.stringify(value)}`,
        )
        continue
      }
      page = decodedPage
    }
    const other = seen.get(prefix)
    if (other !== undefined) {
      problems.push(
        `"${prefix}" is listed twice (${JSON.stringify(other)} and ${JSON.stringify(key)})`,
      )
      continue
    }
    seen.set(prefix, key)
    if (
      pathPrefix.startsWith("/") &&
      (prefix === pathPrefix || prefix.startsWith(`${pathPrefix}/`))
    )
      warnings.push(
        `notFoundPages: the section "${prefix}" starts with the pathPrefix "${pathPrefix}"; sections are site paths without pathPrefix ("${prefix.slice(pathPrefix.length) || "/"}")`,
      )
    scopes.push({ prefix, page: applyTrailingSlashOption(page, trailingSlash), explicit })
  }
  if (problems.length) problems.push(EXAMPLE)
  return { scopes: scopes.sort(compareNotFoundEntries), problems, warnings }
}
