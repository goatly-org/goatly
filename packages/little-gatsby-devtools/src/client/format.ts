import type { PathSegment } from "../protocol"

const integer = new Intl.NumberFormat("en-US")

export function num(value: number | null | undefined): string {
  return value == null ? "–" : integer.format(value)
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"]

export function bytes(value: number | null | undefined): string {
  if (value == null) return "–"
  let unit = 0
  let size = value
  while (size >= 1024 && unit < UNITS.length - 1) {
    size /= 1024
    unit++
  }
  return unit === 0 ? `${value} B` : `${size.toFixed(size < 10 ? 2 : 1)} ${UNITS[unit]}`
}

export function percent(share: number): string {
  if (share > 0 && share < 0.001) return "<0.1%"
  return `${(share * 100).toFixed(1)}%`
}

export function shortDigest(digest: string | null | undefined): string {
  if (!digest) return "–"
  return digest.length > 10 ? `${digest.slice(0, 10)}…` : digest
}

export const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

/** `$.a[3]["b c"]` */
export function formatPath(path: readonly PathSegment[]): string {
  let out = "$"
  for (const segment of path) {
    if (typeof segment === "number") out += `[${segment}]`
    else if (IDENTIFIER.test(segment)) out += `.${segment}`
    else out += `[${JSON.stringify(segment)}]`
  }
  return out
}

export function pathKey(path: readonly PathSegment[]): string {
  return JSON.stringify(path)
}

export function time(ms: number): string {
  return new Date(ms).toLocaleTimeString()
}
