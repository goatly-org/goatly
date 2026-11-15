/**
 * What `require("gatsby")` resolves to inside Node.js code (gatsby-node, plugins).
 * Gatsby's real entry is the browser runtime; in Node only a few helpers make sense.
 */
export function graphql(strings: TemplateStringsArray | string, ...values: unknown[]): string {
  if (typeof strings === "string") return strings
  return strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ""), "")
}

export function withPrefix(path: string, prefix = ""): string {
  if (!path.startsWith("/") || path.startsWith("//")) return path
  return `${prefix.replace(/\/$/, "")}${path}`
}

export const withAssetPrefix = withPrefix

export { reporter } from "../node/reporter"
