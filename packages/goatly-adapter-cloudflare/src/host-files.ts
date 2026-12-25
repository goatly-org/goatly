import fs from "node:fs"
import path from "node:path"

/**
 * `_headers` and `_redirects` in public/, which the site may have itself (from static/, or by a
 * plugin). The adapter's lines are between comments, so that the next build can replace them.
 */
const START = "# @goatly/adapter-cloudflare start"
const END = "# @goatly/adapter-cloudflare end"

/** the lines of the site itself */
export function readOwnLines(file: string): string[] {
  let content: string
  try {
    content = fs.readFileSync(file, "utf8")
  } catch {
    return []
  }
  const lines: string[] = []
  let inside = false
  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === START) inside = true
    else if (line.trim() === END) inside = false
    else if (!inside) lines.push(line)
  }
  while (lines.at(-1)?.trim() === "") lines.pop()
  return lines
}

export const block = (lines: string[]) => (lines.length ? [START, ...lines, END] : [])

/** writes the file, or removes it when nothing is left in it */
export function writeLines(file: string, lines: string[]) {
  if (!lines.length) return fs.rmSync(file, { force: true })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${lines.join("\n")}\n`)
}
