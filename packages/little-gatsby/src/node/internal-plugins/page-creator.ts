import fs from "node:fs"
import path from "node:path"
import slugify from "@sindresorhus/slugify"
import { glob } from "tinyglobby"
import picomatch from "picomatch"
import { store } from "../redux"
import { getNode } from "../datastore"
import { applyTrailingSlashOption, slash } from "../utils/paths"
import type { InternalPluginDefinition } from "../plugins/load-plugins"
import { camelCase } from "../schema/naming"
import { GraphQLString } from "../gql"

// ---------------------------------------------------------------------------
// path helpers (ported from gatsby-page-utils / gatsby-plugin-page-creator)
// ---------------------------------------------------------------------------

/** `blog/index.tsx` → `/blog/`, `about.tsx` → `/about/` */
export function createPath(
  filePath: string,
  withTrailingSlash = true,
  usePathBase = false,
): string {
  const { dir, name, base } = path.posix.parse(slash(filePath))
  const parsedBase = base === "index" ? "" : base
  const parsedName = name === "index" ? "" : name
  const postfix = withTrailingSlash ? "/" : ""
  return path.posix.join("/", dir, usePathBase ? parsedBase : parsedName, postfix)
}

const isTestFile = picomatch([
  "**/__tests__/**/*.?(m)[jt]s?(x)",
  "**/?(*.)+(spec|test).?(m)[jt]s?(x)",
])

export function validatePath(filePath: string): boolean {
  const { name } = path.posix.parse(slash(filePath))
  if (name.startsWith("_") || name.startsWith(".") || name.startsWith("template-")) return false
  if (filePath.endsWith(".d.ts")) return false
  return !isTestFile(slash(filePath))
}

export function ignorePath(filePath: string, ignore?: unknown): boolean {
  if (!ignore) return false
  const settings: any = Array.isArray(ignore)
    ? { patterns: ignore }
    : typeof ignore === "string"
      ? { patterns: [ignore] }
      : ignore
  if (!settings.patterns?.length) return false
  return picomatch(settings.patterns, settings.options ?? {})(slash(filePath))
}

/** `/users/[id]/` → `/users/:id`, `/app/[...]/` → `/app/*`, `/app/[...rest]` → `/app/*rest` */
export function getMatchPath(srcPagesPath: string): string | undefined {
  if (!srcPagesPath.includes("[")) return undefined
  return srcPagesPath
    .replace(/\[\.\.\.\]/g, "*")
    .replace(/\[\.\.\.([^\]]+)\]/g, "*$1")
    .replace(/\[([^\]]+)\]/g, ":$1")
    .replace(/\/$/, "")
}

function removeFileExtension(p: string) {
  return p.replace(/\.[a-z]+$/, "")
}
function extractModel(p: string): string {
  return /\{([a-zA-Z_][\w]*)\./.exec(p)?.[1] ?? ""
}
function extractField(filePart: string): string[] {
  const content = filePart.match(/\{.*?\}/g)
  if (!content) return [""]
  return content.map((c) => c.replace(/[{}]/g, "").replace(/[a-zA-Z_][\w]*\./, ""))
}
function extractFieldWithoutUnion(filePart: string): string[] {
  return extractField(filePart).map((e) => e.replace(/\(.*\)__/g, ""))
}
const switchToPeriodDelimiters = (s: string) => s.replace(/__/g, ".")

function deriveNesting(part: string): string {
  if (!part.includes("__")) return part
  return part
    .split("__")
    .reverse()
    .reduce((acc, p) => {
      const converted = acc.replace(/\(/g, "... on ").replace(/\)/g, "")
      return converted ? `${p}{${converted}}` : `${p}${converted}`
    }, "")
}

function getValue(obj: any, key: string): any {
  return key.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj)
}

// slugify costs about 0.15 ms per value (transliterate builds ~700 regexes per call), and gatsbyPath
// slugifies the same values again on every page that lists them: cache the slugs per options object
const slugCaches = new WeakMap<object, Map<string, string>>()
const NO_OPTIONS = {}
const SLUG_CACHE_SIZE = 10_000

function cachedSlugify(value: string, options?: Record<string, unknown>): string {
  const key = options ?? NO_OPTIONS
  if (typeof key !== "object") return slugify(value, options as any) // the option is not validated
  let cache = slugCaches.get(key)
  if (!cache) slugCaches.set(key, (cache = new Map()))
  let slug = cache.get(value)
  if (slug === undefined) {
    slug = slugify(value, options as any)
    if (cache.size >= SLUG_CACHE_SIZE) cache.clear()
    cache.set(value, slug)
  }
  return slug
}

function safeSlugify(value: unknown, options?: Record<string, unknown>) {
  return String(value)
    .split("/")
    .map((v) => cachedSlugify(v, options))
    .join("/")
}

/** the field paths (period-delimited) that the `{…}` parts of a collection route read */
function collectionFieldKeys(filePath: string): string[] {
  return (filePath.match(/\{.*?\}/g) ?? []).map((slugPart) =>
    switchToPeriodDelimiters(extractFieldWithoutUnion(slugPart)[0]!),
  )
}

/**
 * `resolved`: field values resolved through the schema (gatsbyPath, as Gatsby's getFieldValue),
 * which take precedence over the raw node's values.
 */
export function derivePath(
  filePath: string,
  node: any,
  slugifyOptions?: Record<string, unknown>,
  resolved?: Record<string, unknown>,
) {
  let errors = 0
  let modifiedPath = removeFileExtension(filePath)
  const slugParts = filePath.match(/\{.*?\}/g) ?? []
  for (const slugPart of slugParts) {
    const key = switchToPeriodDelimiters(extractFieldWithoutUnion(slugPart)[0]!)
    const value = getValue(node?.nodes?.[0], key) ?? resolved?.[key] ?? getValue(node, key)
    if (value === undefined) {
      errors++
      continue
    }
    modifiedPath = modifiedPath.replace(slugPart, safeSlugify(value, slugifyOptions))
  }
  modifiedPath = modifiedPath.replace(/\/\/+/g, "/")
  if (/^\/?$/.test(modifiedPath)) modifiedPath = "index"
  return { errors, derivedPath: modifiedPath }
}

function getCollectionRouteParams(urlTemplate: string, urlPath: string) {
  const params: Record<string, string> = {}
  const cleaned = removeFileExtension(urlTemplate)
  const templateParts = cleaned.split("/")
  const templateRegex = cleaned
    .replace(/\./g, "\\.")
    .replace(/(\{.*?\})/g, "(.+)")
    .split("/")
  const urlParts = urlPath.split("/")
  templateParts.forEach((part, i) => {
    if (!part.includes("{") || !part.includes("}")) return
    const match = urlParts[i]?.match(templateRegex[i]!)
    if (!match) return
    extractFieldWithoutUnion(part).forEach((k, j) => {
      params[k] = match[j + 1]!
    })
  })
  return params
}

function generateCollectionQuery(model: string, filePath: string): string {
  const parts = slash(filePath).split("/")
  if (!parts.some((s) => s.includes(".id}"))) parts.push("{Model.id}")
  parts.push("{Model.internal__contentFilePath}")
  const fields = parts
    .filter((p) => p.includes("{") && p.includes("}"))
    .flatMap((p) => extractField(p).map(deriveNesting))
  return `{${camelCase(`all ${model}`)}{nodes{${[...new Set(fields)].join(",")}}}}`
}

function reverseLookupParams(node: any, filePath: string) {
  const params: Record<string, unknown> = { id: node.id }
  for (const part of slash(filePath).split("/")) {
    for (const extract of extractFieldWithoutUnion(part)) {
      if (!extract) continue
      params[extract] = getValue(node, switchToPeriodDelimiters(extract))
    }
  }
  return params
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

function pageExtensions(): string[] {
  return store
    .getState()
    .program.extensions.filter(
      (e) =>
        [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mdx", ".md"].includes(e) ||
        !e.endsWith(".json"),
    )
}

/** extensions of page files, with their dot: the site's resolvable extensions (e.g. `.mdx`) included */
export function pageFileExtensions(): string[] {
  return pageExtensions().filter((e) => e !== ".json" && e !== ".wasm")
}

async function findPageFiles(pagesPath: string): Promise<string[]> {
  if (!fs.existsSync(pagesPath)) return []
  const exts = pageFileExtensions().map((e) => e.slice(1))
  const files = await glob(`**/*.{${exts.join(",")}}`, {
    cwd: pagesPath,
    ignore: ["**/node_modules/**"],
  })
  return files.sort()
}

export function createPageCreatorPlugin(
  options: Record<string, unknown>,
): InternalPluginDefinition {
  const pagesPath = path.resolve(String(options.path ?? "src/pages"))
  const collectionTypes = new Map<string, string[]>() // collection query -> files
  const state = { files: new Set<string>() }

  const createFilePage = (filePath: string, actions: any) => {
    if (!validatePath(filePath) || ignorePath(filePath, options.ignore)) return
    if (filePath.includes("{")) return // collection routes are created in createPages
    const absolutePath = slash(path.join(pagesPath, filePath))
    const trailingSlash = store.getState().config.trailingSlash
    const createdPath = createPath(filePath)
    actions.createPage({
      path: applyTrailingSlashOption(createdPath, trailingSlash),
      matchPath: filePath.includes("[") ? getMatchPath(createdPath) : undefined,
      component: absolutePath,
      context: {},
    })
  }

  return {
    name: "gatsby-plugin-page-creator",
    resolve: pagesPath,
    options: { ...options, path: pagesPath },
    module: {
      async onPluginInit() {
        collectionTypes.clear()
        for (const file of await findPageFiles(pagesPath)) {
          if (!file.includes("{") || !validatePath(file)) continue
          const model = extractModel(file)
          if (!model) continue
          const key = camelCase(`all ${model}`)
          collectionTypes.set(key, [...(collectionTypes.get(key) ?? []), file])
        }
      },
      async createPagesStatefully({ actions }: any) {
        const files = await findPageFiles(pagesPath)
        state.files = new Set(files)
        for (const file of files) createFilePage(file, actions)
      },
      async createPages({ actions, graphql, reporter }: any) {
        const trailingSlash = store.getState().config.trailingSlash
        const files = await findPageFiles(pagesPath)
        for (const filePath of files) {
          if (
            !filePath.includes("{") ||
            !validatePath(filePath) ||
            ignorePath(filePath, options.ignore)
          )
            continue
          const model = extractModel(filePath)
          if (!model) continue
          const absolutePath = slash(path.join(pagesPath, filePath))
          const query = generateCollectionQuery(model, filePath)
          const { data, errors } = await graphql(query)
          if (errors?.length) {
            reporter.panicOnBuild({
              context: {
                sourceMessage: `Could not create collection route pages for "${filePath}":\n${errors.map((e: any) => e.message).join("\n")}`,
              },
            })
            continue
          }
          const nodes: any[] = (Object.values(Object.values(data ?? {})[0] ?? {})[0] as any[]) ?? []
          const known = new Set<string>()
          for (const node of nodes) {
            const { derivedPath } = derivePath(filePath, node, options.slugify as any)
            const createdPath = createPath(derivedPath, derivedPath.endsWith("/"), true)
            const pagePath = applyTrailingSlashOption(createdPath, trailingSlash)
            if (known.has(pagePath)) continue
            known.add(pagePath)
            const params = getCollectionRouteParams(createPath(filePath), createdPath)
            const contentFilePath = node.internal?.contentFilePath
            actions.createPage({
              path: pagePath,
              matchPath: getMatchPath(createdPath),
              component: contentFilePath
                ? `${absolutePath}?__contentFilePath=${contentFilePath}`
                : absolutePath,
              context: { ...reverseLookupParams(node, filePath), __params: params },
            })
          }
        }
      },
      setFieldsOnGraphQLNodeType({ type }: any) {
        const key = camelCase(`all ${type.name}`)
        if (!collectionTypes.has(key)) return {}
        const trailingSlash = store.getState().config.trailingSlash
        return {
          gatsbyPath: {
            type: GraphQLString,
            args: { filePath: { type: GraphQLString } },
            async resolve(source: any, { filePath }: { filePath: string }, context?: any) {
              const appendParents = (n: any): any => {
                const copy = { ...n }
                if (copy.parent) {
                  const parent = getNode(copy.parent)
                  if (parent) copy.parent = appendParents(parent)
                }
                return copy
              }
              // like Gatsby's resolver, values go through the schema (linked nodes, @proxy and
              // custom resolvers), as in the query results that createPages derives the pages from
              let resolved: Record<string, unknown> | undefined
              if (context?.nodeModel) {
                resolved = {}
                for (const key of collectionFieldKeys(filePath)) {
                  try {
                    resolved[key] = await context.nodeModel.getFieldValue(source, key)
                  } catch {}
                }
              }
              const { derivedPath } = derivePath(
                filePath,
                appendParents(source),
                options.slugify as any,
                resolved,
              )
              // same arguments as for the page createPages creates (and as Gatsby's resolver)
              return applyTrailingSlashOption(
                createPath(derivedPath, derivedPath.endsWith("/"), true),
                trailingSlash,
              )
            },
          },
        }
      },
    },
  }
}

/** exported for the dev server (page file watching) */
export { findPageFiles }
