/**
 * HTML for the few elements of an image (img, picture, source, div, noscript), from React-style
 * props: what gatsby-plugin-image renders with react-dom/server's renderToStaticMarkup in the
 * browser, without loading react-dom/server there.
 */
import type { CSSProperties } from "react"

// CSS properties that take numbers without a unit (React's list, for what images use)
const UNITLESS = new Set([
  `animationIterationCount`,
  `aspectRatio`,
  `flex`,
  `flexGrow`,
  `flexShrink`,
  `fontWeight`,
  `lineHeight`,
  `opacity`,
  `order`,
  `orphans`,
  `scale`,
  `widows`,
  `zIndex`,
  `zoom`,
])

const ESCAPES: Record<string, string> = {
  "&": `&amp;`,
  "<": `&lt;`,
  ">": `&gt;`,
  '"': `&quot;`,
  "'": `&#x27;`,
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c]!)
}

function cssName(name: string): string {
  if (name.startsWith(`--`)) return name
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^ms-/, `-ms-`)
}

export function styleToString(style: CSSProperties): string {
  const out: string[] = []
  for (const [name, value] of Object.entries(style)) {
    if (value === null || value === undefined || typeof value === `boolean` || value === ``)
      continue
    const css =
      typeof value === `number` && value !== 0 && !UNITLESS.has(name) && !name.startsWith(`--`)
        ? `${value}px`
        : String(value).trim()
    out.push(`${cssName(name)}:${css}`)
  }
  return out.join(`;`)
}

const SKIPPED = new Set([
  `children`,
  `key`,
  `ref`,
  `dangerouslySetInnerHTML`,
  `suppressHydrationWarning`,
  `suppressContentEditableWarning`,
])
const RENAMED: Record<string, string> = { className: `class`, htmlFor: `for` }
// attributes whose true is the string "true", not an empty boolean attribute
const ENUMERATED = new Set([`draggable`, `spellcheck`, `contenteditable`])

/** the attributes of an element (` name="value"`…) */
export function attributes(props: Record<string, unknown>): string {
  let out = ``
  for (const [key, value] of Object.entries(props)) {
    if (SKIPPED.has(key) || value === undefined || value === null) continue
    if (typeof value === `function` || typeof value === `symbol`) continue
    if (/^on[A-Z]/.test(key)) continue
    const name = RENAMED[key] ?? (key.includes(`-`) ? key : key.toLowerCase())
    const dataOrAria = name.startsWith(`data-`) || name.startsWith(`aria-`)
    if (key === `style`) {
      const css = styleToString(value as CSSProperties)
      if (css) out += ` style="${escapeHtml(css)}"`
      continue
    }
    if (typeof value === `boolean`) {
      if (dataOrAria || ENUMERATED.has(name)) out += ` ${name}="${value}"`
      else if (value) out += ` ${name}=""`
      continue
    }
    out += ` ${name}="${escapeHtml(String(value))}"`
  }
  return out
}

const VOID = new Set([`img`, `source`, `br`, `hr`, `input`, `meta`, `link`])

export function element(
  tag: string,
  props: Record<string, unknown>,
  ...children: string[]
): string {
  const open = `<${tag}${attributes(props)}>`
  return VOID.has(tag) ? open : `${open}${children.join(``)}</${tag}>`
}
