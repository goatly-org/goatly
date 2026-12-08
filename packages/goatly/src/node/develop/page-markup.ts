/**
 * Runs `transform` (Vite's HTML transform: its client, plugins' transformIndexHtml) over a document
 * without the page's markup in it (`markup`: the parts React rendered, as renderPage wrote them),
 * and puts the markup back as it was. Vite rewrites what it processes: a `srcset` is joined anew
 * (its line breaks become spaces), inline module scripts become modules of their own, `%NAME%`
 * becomes the value of an env variable…, and the page would not hydrate to the same DOM. A build
 * leaves the markup as React rendered it, as does Gatsby.
 *
 * Each part is left out where it first occurs (outside the others). One that isn't in the document
 * as it is (a site's html.js may change it) is transformed with the rest; when the transform loses
 * a placeholder (e.g. a plugin removes comments), the whole document is transformed.
 */
export async function transformAroundMarkup(
  html: string,
  markup: readonly string[],
  transform: (html: string) => Promise<string>,
): Promise<string> {
  const ranges: Array<{ start: number; end: number; text: string }> = []
  for (const text of markup) {
    if (!text) continue
    let at = html.indexOf(text)
    while (at !== -1 && ranges.some((r) => at < r.end && at + text.length > r.start))
      at = html.indexOf(text, at + 1)
    if (at !== -1) ranges.push({ start: at, end: at + text.length, text })
  }
  if (!ranges.length) return transform(html)
  ranges.sort((a, b) => a.start - b.start)
  const id = Math.random().toString(36).slice(2)
  const placeholder = (i: number) => `<!--goatly-page-markup-${id}-${i}-->`
  let masked = ""
  let from = 0
  for (const [i, range] of ranges.entries()) {
    masked += html.slice(from, range.start) + placeholder(i)
    from = range.end
  }
  masked += html.slice(from)
  const transformed = await transform(masked)
  let result = ""
  from = 0
  for (const [i, range] of ranges.entries()) {
    const at = transformed.indexOf(placeholder(i), from)
    if (at === -1) return transform(html)
    result += transformed.slice(from, at) + range.text
    from = at + placeholder(i).length
  }
  return result + transformed.slice(from)
}
