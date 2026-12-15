import crypto from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

/** a gatsby-remark-* plugin, as goatly resolves the entries of `gatsbyRemarkPlugins` */
export interface GatsbyRemarkPlugin {
  resolve: string
  /** its main module: a function of `{ markdownAST, markdownNode, … }` and the options */
  module?: ((args: Record<string, unknown>, options: Record<string, unknown>) => unknown) & {
    setParserPlugins?: (options: Record<string, unknown>) => unknown[]
  }
  pluginOptions?: Record<string, unknown>
  options?: Record<string, unknown>
}

export interface MdxOptions {
  /** the extensions of the files that are compiled, with their dot */
  extensions: string[]
  /** options of @mdx-js/mdx 3 (`remarkPlugins`, `rehypePlugins`, `remarkRehypeOptions`, …) */
  mdxOptions: Record<string, any>
  gatsbyRemarkPlugins: GatsbyRemarkPlugin[]
  /** where MDX content gets its components from (`useMDXComponents`), or `false` for props only */
  provider: string | false
  /** how files with a Markdown extension (`.md`, `.markdown`) are compiled, or a function of the file */
  mdFormat: "md" | "mdx" | ((file: string) => "md" | "mdx")
  /** gatsby-plugin-mdx 3's option: `true` for a `File` node that gets no `Mdx` node */
  shouldBlockNodeFromTransformation?: (node: any) => boolean
}

export const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"])

/** the plugin options with their defaults */
export function normalizeOptions(raw: Record<string, any> | undefined): MdxOptions {
  const options = raw ?? {}
  return {
    extensions:
      Array.isArray(options.extensions) && options.extensions.length
        ? options.extensions
        : [".mdx"],
    mdxOptions: options.mdxOptions ?? {},
    gatsbyRemarkPlugins: Array.isArray(options.gatsbyRemarkPlugins)
      ? options.gatsbyRemarkPlugins
      : [],
    provider: options.provider === false ? false : (options.provider ?? "@mdx-js/react"),
    mdFormat:
      typeof options.mdFormat === "function"
        ? options.mdFormat
        : options.mdFormat === "mdx"
          ? "mdx"
          : "md",
    shouldBlockNodeFromTransformation:
      typeof options.shouldBlockNodeFromTransformation === "function"
        ? options.shouldBlockNodeFromTransformation
        : undefined,
  }
}

/** how a file with a Markdown extension is compiled: as Markdown or as MDX (`mdFormat`) */
export function markdownFormat(options: MdxOptions, file: string): "md" | "mdx" {
  const format = typeof options.mdFormat === "function" ? options.mdFormat(file) : options.mdFormat
  return format === "mdx" ? "mdx" : "md"
}

const require = createRequire(import.meta.url)
const VERSIONS = [
  (require("../package.json") as { version: string }).version,
  // (@mdx-js/mdx exports no package.json: its main module is at the package's root)
  JSON.parse(
    fs.readFileSync(
      path.join(path.dirname(require.resolve("@mdx-js/mdx")), "package.json"),
      "utf8",
    ),
  ).version,
].join()

/**
 * A stable text of a value for the fingerprint: functions (remark and rehype plugins) by their
 * name and source, objects with their keys sorted, and each object once (plugins' options can
 * point back to themselves).
 */
function describe(value: unknown, seen: Set<object>): string {
  if (typeof value === "function") return `fn:${value.name}:${value.toString()}`
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined"
  if (seen.has(value)) return "[seen]"
  seen.add(value)
  if (value instanceof RegExp || value instanceof Date) return String(value)
  if (Array.isArray(value)) return `[${value.map((v) => describe(v, seen)).join(",")}]`
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${describe((value as any)[k], seen)}`)
    .join(",")}}`
}

/**
 * What the output of a compile depends on besides the file: the options (their plugins included),
 * the versions of this package and of @mdx-js/mdx, and the settings of the site that the compile
 * reads. A compiled file in the cache is used only with the same fingerprint.
 */
export function optionsFingerprint(options: MdxOptions, settings: Record<string, unknown>): string {
  const plugins = options.gatsbyRemarkPlugins.map((p) => ({
    resolve: p.resolve,
    options: p.pluginOptions ?? p.options,
    module: p.module,
  }))
  return crypto
    .createHash("sha256")
    .update(VERSIONS)
    .update(describe({ ...options, gatsbyRemarkPlugins: plugins, settings }, new Set()))
    .digest("hex")
    .slice(0, 32)
}
