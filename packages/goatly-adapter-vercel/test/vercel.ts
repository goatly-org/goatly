import type { VercelRoute } from "../src/routes"

export interface Answer {
  status: number
  /** the file, or the URL of another server */
  file?: string
  headers: Record<string, string>
}

/**
 * Answers a request like Vercel, as far as its docs describe the routes that the adapter writes:
 * https://vercel.com/docs/build-output-api/configuration#routes
 */
export function request(routes: VercelRoute[], files: string[], url: string): Answer {
  const { pathname, host } = new URL(
    url.startsWith("//") ? `https://site.example${url}` : url,
    "https://site.example",
  )
  const headers: Record<string, string> = {}
  const find = (path: string) => {
    const name = decodeURIComponent(path)
    const index = `${name.replace(/\/$/, "")}/index.html`
    return files.find((f) => f === name) ?? files.find((f) => f === index)
  }
  const phase = (name?: string) => {
    const start = name ? routes.findIndex((r) => "handle" in r && r.handle === name) + 1 : 0
    if (name && !start) return []
    const end = routes.findIndex((r, i) => i >= start && "handle" in r)
    return routes.slice(start, end < 0 ? undefined : end)
  }
  const run = (name?: string): Answer | undefined => {
    for (const route of phase(name)) {
      if ("handle" in route) continue
      const match = new RegExp(route.src, route.caseSensitive ? "" : "i").exec(pathname)
      if (!match || route.has?.some((h) => !new RegExp(`^${h.value}$`).test(host))) continue
      const fill = (s: string) => s.replace(/\$(\d)/g, (_, i) => match[i] ?? "")
      for (const [key, value] of Object.entries(route.headers ?? {}))
        headers[key.toLowerCase()] = fill(value)
      if (route.continue) continue
      if (!route.dest) return route.status ? { status: route.status, headers } : undefined
      const dest = fill(route.dest)
      const file = /^https?:/.test(dest) ? dest : find(dest)
      if (file) return { status: route.status ?? 200, file, headers }
    }
    return undefined
  }
  const early = run()
  if (early) return early
  const file = find(pathname)
  if (file) return { status: 200, file, headers }
  return run("filesystem") ?? run("error") ?? { status: 404, headers }
}
