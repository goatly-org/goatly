// Route matching utilities (compatible with @reach/router semantics, incl. ranking)

export interface MatchResult {
  route: { path: string; value?: any; default?: boolean }
  params: Record<string, string>
  uri: string
}

const paramRe = /^:(.+)/
const SEGMENT_POINTS = 4
const STATIC_POINTS = 3
const DYNAMIC_POINTS = 2
const SPLAT_PENALTY = 1
const ROOT_POINTS = 1

/** without slashes at the start and the end (no regular expression: `/\/+$/` is slow for many slashes) */
export function trimSlashes(path: string): string {
  let start = 0
  let end = path.length
  while (start < end && path[start] === "/") start++
  while (end > start && path[end - 1] === "/") end--
  return path.slice(start, end)
}

const segmentize = (uri: string): string[] => trimSlashes(uri).split("/")

const isRootSegment = (s: string) => s === ""
const isDynamic = (s: string) => paramRe.test(s)
const isSplat = (s: string) => !!s && s[0] === "*"

function rankRoute(path: string, isDefault = false): number {
  if (isDefault) return 0
  return segmentize(path).reduce((score, segment) => {
    score += SEGMENT_POINTS
    if (isRootSegment(segment)) score += ROOT_POINTS
    else if (isDynamic(segment)) score += DYNAMIC_POINTS
    else if (isSplat(segment)) score -= SEGMENT_POINTS + SPLAT_PENALTY
    else score += STATIC_POINTS
    return score
  }, 0)
}

export function rankRoutes<T extends { path: string; default?: boolean }>(routes: T[]): T[] {
  return routes
    .map((route, index) => ({ route, index, score: rankRoute(route.path, route.default) }))
    .sort((a, b) => (a.score < b.score ? 1 : a.score > b.score ? -1 : a.index - b.index))
    .map((r) => r.route)
}

/** Matches `uri` against a route path like `/users/:id` or `/app/*` (named splat `*rest` supported). */
export function match(path: string, uri: string): MatchResult | null {
  const r = pick([{ path }], uri)
  return r
}

type Picked<T> = (MatchResult & { route: T }) | null

export function pick<T extends { path: string; default?: boolean }>(
  routes: T[],
  uri: string,
): Picked<T> {
  return createPicker(routes)(uri)
}

/** `pick` for many URIs: ranks the routes and splits their paths once */
export function createPicker<T extends { path: string; default?: boolean }>(
  routes: T[],
): (uri: string) => Picked<T> {
  const ranked = rankRoutes(routes).map((route) => ({ route, segments: segmentize(route.path) }))
  return (uri) => pickRanked(ranked, uri)
}

function pickRanked<T extends { path: string; default?: boolean }>(
  ranked: Array<{ route: T; segments: string[] }>,
  uri: string,
): Picked<T> {
  let matched: (MatchResult & { route: T }) | null = null
  let defaultRoute: T | undefined
  const [uriPathname] = uri.split("?")
  const uriSegments = segmentize(uriPathname!)
  const isRootUri = uriSegments[0] === ""
  for (const { route, segments: routeSegments } of ranked) {
    if (route.default) {
      defaultRoute = route
      continue
    }
    const params: Record<string, string> = {}
    const max = Math.max(uriSegments.length, routeSegments.length)
    let index = 0
    let missed = false
    for (; index < max; index++) {
      const routeSegment = routeSegments[index]
      const uriSegment = uriSegments[index]
      if (routeSegment !== undefined && isSplat(routeSegment)) {
        const param = routeSegment.slice(1) || "*"
        const value = uriSegments.slice(index).map(decodeURIComponent).join("/")
        params[param] = value
        if (param !== "*") params["*"] = value
        break
      }
      if (uriSegment === undefined) {
        missed = true
        break
      }
      const dynamicMatch = routeSegment !== undefined ? paramRe.exec(routeSegment) : null
      if (dynamicMatch && !isRootUri) {
        params[dynamicMatch[1]!] = decodeURIComponent(uriSegment)
      } else if (routeSegment !== uriSegment) {
        missed = true
        break
      }
    }
    if (!missed) {
      matched = { route, params, uri: `/${uriSegments.slice(0, index).join("/")}` }
      break
    }
  }
  if (!matched && defaultRoute) return { route: defaultRoute, params: {}, uri }
  return matched
}

export function resolve(to: string, base: string): string {
  if (to.startsWith("/")) return to
  const [toPathname, toQuery] = to.split("?")
  const [basePathname] = base.split("?")
  const toSegments = segmentize(toPathname!)
  const baseSegments = segmentize(basePathname!)
  if (toSegments[0] === "") return addQuery(basePathname!, toQuery)
  if (!toSegments[0]!.startsWith(".")) {
    const pathname = baseSegments.concat(toSegments).join("/")
    return addQuery((basePathname === "/" ? "" : "/") + pathname, toQuery)
  }
  const allSegments = baseSegments.concat(toSegments)
  const segments: string[] = []
  for (const segment of allSegments) {
    if (segment === "..") segments.pop()
    else if (segment !== ".") segments.push(segment)
  }
  return addQuery(`/${segments.join("/")}`, toQuery)
}

function addQuery(pathname: string, query?: string) {
  return pathname + (query ? `?${query}` : "")
}

export function insertParams(path: string, params: Record<string, string>): string {
  const [pathBase, query = ""] = path.split("?")
  const segments = segmentize(pathBase!)
  const constructed = `/${segments
    .map((segment) => {
      const m = paramRe.exec(segment)
      return m ? params[m[1]!] : segment
    })
    .join("/")}`
  const { location: { search = "" } = {} } = params as any
  const searchSplit = search.split("?")[1] || ""
  return addQuery(constructed, query || searchSplit)
}
