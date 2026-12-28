/**
 * How Cloudflare applies `_headers` and `_redirects`, after the code of its asset Worker
 * (wrangler 4.177): https://github.com/cloudflare/workers-sdk/tree/main/packages/workers-shared
 */

const toRegExp = (pattern: string) =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&"))
      .join("(?<splat>.*)")
      .replace(/:([A-Za-z]\w*)/g, "(?<$1>[^/]+)")}$`,
  )

const linesOf = (text: string) =>
  text.split("\n").flatMap((line) => (/^\s*(#|$)/.test(line) ? [] : [line.trim()]))

export function createHost(headersFile: string, redirectsFile: string) {
  const blocks = new Map<string, { set: Map<string, string>; unset: string[] }>()
  let block: { set: Map<string, string>; unset: string[] }
  for (const line of linesOf(headersFile)) {
    if (line.startsWith("/")) {
      block = blocks.get(line) ?? { set: new Map(), unset: [] }
      blocks.set(line, block)
    } else if (line.startsWith("! ")) block!.unset.push(line.slice(2))
    else {
      const [, name, value] = /^([^:]+):\s*(.*)$/.exec(line)!
      const before = block!.set.get(name!.toLowerCase())
      block!.set.set(name!.toLowerCase(), before ? `${before}, ${value}` : value!)
    }
  }
  const sorted = [...blocks].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))

  const fixed = new Map<string, { status: number; to: string }>()
  const patterns: Array<{ regExp: RegExp; status: number; to: string }> = []
  for (const line of linesOf(redirectsFile)) {
    const [from, to, status = "302"] = line.split(/\s+/) as [string, string, string?]
    const rule = { status: Number(status), to }
    if (/\*|:[A-Za-z]/.test(from) || patterns.length)
      patterns.push({ regExp: toRegExp(from), ...rule })
    else if (!fixed.has(from)) fixed.set(from, rule)
  }

  return {
    headerRules: blocks.size,
    /** the headers of a response, but for Cloudflare's own */
    headers(url: string): Record<string, string> {
      const headers = new Map<string, string>()
      for (const [path, { set, unset }] of sorted) {
        if (!toRegExp(path).test(url)) continue
        for (const name of unset) headers.delete(name)
        for (const [name, value] of set)
          headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value)
      }
      return Object.fromEntries(headers)
    },
    /** the first redirect or rewrite for a URL: they apply before files */
    request(url: string): { status: number; to: string } | undefined {
      const rule = fixed.get(url)
      if (rule) return rule
      for (const { regExp, status, to } of patterns) {
        const match = regExp.exec(url)
        if (!match) continue
        let target = to
        for (const [name, value] of Object.entries(match.groups ?? {}))
          target = target.replaceAll(`:${name}`, value)
        return { status, to: target }
      }
      return undefined
    },
  }
}
