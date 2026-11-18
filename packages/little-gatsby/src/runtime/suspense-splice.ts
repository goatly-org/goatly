/**
 * Turns Redact's streamed (out-of-order) Suspense output into static markup with every boundary
 * in place – on the server, what Redact's reveal runtime (`$RC`) does in the browser.
 *
 * Redact's `renderToPipeableStream` writes a boundary that suspended as
 *   shell:  <!--$?N--><div id="B:N">fallback</div><!--/$-->  …  <script>RUNTIME</script>
 *   later:  [resource hints] <div hidden id="S:N">content</div><script>$RC(N)</script>
 *           (or `$RL(N,[[href,precedence,…attributes]])` when the content needs stylesheets)
 * and the runtime replaces the fallback with the content and marks the boundary resolved
 * (`<!--$N-->`). The content of a boundary can have boundaries of its own, revealed later.
 *
 * The result is the markup of a synchronous render (`<!--$N-->content<!--/$-->`, which Redact's
 * hydration adopts), plus the resource hints and stylesheets written after the shell, which go
 * into `<head>`. Returns undefined if the output does not have this form.
 */
export function spliceSuspenseBoundaries(
  html: string,
  runtime: string,
): { html: string; head: string } | undefined {
  const runtimeTag = `<script>${runtime}</script>`
  const at = html.indexOf(runtimeTag)
  if (at === -1) return undefined
  let doc = html.slice(0, at)
  const tail = html.slice(at + runtimeTag.length)
  let head = ""
  let pos = 0
  while (pos < tail.length) {
    if (tail.startsWith('<div hidden id="S:', pos)) {
      const idStart = pos + '<div hidden id="S:'.length
      const idEnd = tail.indexOf('">', idStart)
      const id = tail.slice(idStart, idEnd)
      if (idEnd === -1 || !/^\d+$/.test(id)) return undefined
      const contentStart = idEnd + 2
      // the content ends where its reveal script starts
      const rc = tail.indexOf(`</div><script>$RC(${id})</script>`, contentStart)
      const rl = tail.indexOf(`</div><script>$RL(${id},`, contentStart)
      const end = rc !== -1 && (rl === -1 || rc < rl) ? rc : rl
      if (end === -1) return undefined
      const content = tail.slice(contentStart, end)
      const scriptStart = end + "</div>".length
      const scriptEnd = tail.indexOf("</script>", scriptStart)
      if (scriptEnd === -1) return undefined
      pos = scriptEnd + "</script>".length
      const replaced = replaceFallback(doc, id, content)
      // (a boundary inside a fallback that was replaced already: `$RC` skips it too)
      if (replaced === undefined) continue
      doc = replaced
      if (end === rl) {
        const styles = parseStyles(
          tail.slice(scriptStart + `<script>$RL(${id},`.length, scriptEnd),
          (href) => hasStylesheet(doc, href) || hasStylesheet(head, href),
        )
        if (styles === undefined) return undefined
        head += styles
      }
    } else if (tail.startsWith("<script>$RB(", pos)) {
      // client rendering requested for the boundary (or an error, which fails the page anyway):
      // what `$RB` does – the fallback stays, the boundary is marked
      const end = tail.indexOf(")</script>", pos)
      if (end === -1) return undefined
      const [id, error] = tail.slice(pos + "<script>$RB(".length, end).split(",")
      pos = end + ")</script>".length
      const marked = markFallback(doc, id!, error ? "$E" : "$!")
      if (marked !== undefined) doc = marked
    } else {
      // resource hints written between boundaries (`<link …>`, `<script async …></script>`, `<style …>`).
      // Stylesheets found late are written with media="not all", which `$RC` removes when it
      // moves them into <head>.
      const next = nextChunk(tail, pos)
      head += tail
        .slice(pos, next)
        .replace(/(<(?:style|link)\b[^>]*?) media="not all"(?=[^>]*\sdata-precedence=)/g, "$1")
      pos = next
    }
  }
  return { html: doc, head }
}

function nextChunk(tail: string, pos: number): number {
  const candidates = [
    tail.indexOf('<div hidden id="S:', pos + 1),
    tail.indexOf("<script>$RB(", pos + 1),
  ]
  const found = candidates.filter((i) => i !== -1)
  return found.length ? Math.min(...found) : tail.length
}

const BOUNDARY_START = /<!--\$[?!E]?\d*-->/y
const BOUNDARY_END = "<!--/$-->"

/** Index of the `<!--/$-->` that closes the boundary whose content starts at `from`. */
function boundaryEnd(doc: string, from: number): number {
  let depth = 0
  let pos = from
  for (;;) {
    const next = doc.indexOf("<!--", pos)
    if (next === -1) return -1
    if (doc.startsWith(BOUNDARY_END, next)) {
      if (depth === 0) return next
      depth--
      pos = next + BOUNDARY_END.length
      continue
    }
    BOUNDARY_START.lastIndex = next
    if (BOUNDARY_START.test(doc)) {
      depth++
      pos = BOUNDARY_START.lastIndex
    } else pos = next + 4
  }
}

/** `<!--$?N--><div id="B:N">fallback</div><!--/$-->` → `<!--$N-->content<!--/$-->` */
function replaceFallback(doc: string, id: string, content: string): string | undefined {
  const open = `<!--$?${id}--><div id="B:${id}">`
  const start = doc.indexOf(open)
  if (start === -1) return undefined
  const end = boundaryEnd(doc, start + open.length)
  if (end === -1 || !doc.endsWith("</div>", end)) return undefined
  return `${doc.slice(0, start)}<!--$${id}-->${content}${doc.slice(end)}`
}

/** `<!--$?N--><div id="B:N">` → `<!--$!N--><div>` (`$RB`: the fallback stays) */
function markFallback(doc: string, id: string, marker: string): string | undefined {
  const open = `<!--$?${id}--><div id="B:${id}">`
  const start = doc.indexOf(open)
  if (start === -1) return undefined
  return `${doc.slice(0, start)}<!--${marker}${id}--><div>${doc.slice(start + open.length)}`
}

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

const hasStylesheet = (html: string, href: string) =>
  html.includes(`<link rel="stylesheet" href="${escapeAttribute(href)}"`)

/**
 * `$RL`'s stylesheets (`[[href, precedence, name, value, …]]`) as `<link rel="stylesheet">`, except
 * those that are in the document already (`$RL` reuses them too).
 */
function parseStyles(json: string, exists: (href: string) => boolean): string | undefined {
  let list: unknown
  try {
    list = JSON.parse(json.replace(/\)$/, ""))
  } catch {
    return undefined
  }
  if (!Array.isArray(list)) return undefined
  let out = ""
  for (const entry of list) {
    if (!Array.isArray(entry) || entry.some((v) => typeof v !== "string")) return undefined
    const [href, precedence, ...attributes] = entry as string[]
    if (exists(href!)) continue
    let tag = `<link rel="stylesheet" href="${escapeAttribute(href!)}" data-precedence="${escapeAttribute(precedence!)}"`
    for (let i = 0; i + 1 < attributes.length; i += 2)
      tag += ` ${attributes[i]}="${escapeAttribute(attributes[i + 1]!)}"`
    out += `${tag}/>`
  }
  return out
}

/**
 * Redact's `renderToString` (no streaming) leaves a boundary that suspended pending –
 * `<!--$?N--><div id="B:N">fallback</div><!--/$-->`, whose content never arrives, so the browser
 * would show the fallback forever. Like React's `renderToString`, make such boundaries
 * client-rendered (`<!--$!N-->fallback<!--/$-->`): the browser renders their content.
 */
export function clientRenderPendingBoundaries(html: string): string {
  let out = html
  let from = 0
  for (;;) {
    const start = out.indexOf("<!--$?", from)
    if (start === -1) return out
    const m = /^<!--\$\?(\d+)--><div id="B:\1">/.exec(out.slice(start, start + 64))
    if (!m) {
      from = start + 6
      continue
    }
    const contentStart = start + m[0].length
    const end = boundaryEnd(out, contentStart)
    if (end === -1 || !out.endsWith("</div>", end)) {
      from = contentStart
      continue
    }
    const fallback = out.slice(contentStart, end - "</div>".length)
    out = `${out.slice(0, start)}<!--$!${m[1]}-->${fallback}${out.slice(end)}`
    from = start
  }
}
