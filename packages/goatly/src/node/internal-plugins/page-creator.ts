import fs from "node:fs"
import path from "node:path"
import slugify from "@sindresorhus/slugify"
// Gatsby's slugify: only to warn about the collection route URLs that changed (see createPages)
import gatsbySlugify from "slugify-1"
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
const slugCaches = { current: new WeakMap<object, Map<string, string>>(), gatsby: new WeakMap() }
const NO_OPTIONS = {}
const SLUG_CACHE_SIZE = 10_000

function cachedSlugify(value: string, options?: Record<string, unknown>, gatsby = false): string {
  const fn: (v: string, o?: any) => string = gatsby ? gatsbySlugify : slugify
  const key = options ?? NO_OPTIONS
  if (typeof key !== "object") return fn(value, options) // the option is not validated
  const caches = gatsby ? slugCaches.gatsby : slugCaches.current
  let cache = caches.get(key)
  if (!cache) caches.set(key, (cache = new Map()))
  let slug = cache.get(value)
  if (slug === undefined) {
    slug = fn(value, options)
    if (cache.size >= SLUG_CACHE_SIZE) cache.clear()
    cache.set(value, slug)
  }
  return slug
}

function safeSlugify(value: unknown, options?: Record<string, unknown>, gatsby?: boolean) {
  return String(value)
    .split("/")
    .map((v) => cachedSlugify(v, options, gatsby))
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
 * which take precedence over the raw node's values. `gatsby`: slugify like Gatsby
 * (@sindresorhus/slugify 1.x), for the URL that Gatsby gives the page.
 */
export function derivePath(
  filePath: string,
  node: any,
  slugifyOptions?: Record<string, unknown>,
  resolved?: Record<string, unknown>,
  gatsby?: boolean,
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
    modifiedPath = modifiedPath.replace(slugPart, safeSlugify(value, slugifyOptions, gatsby))
  }
  modifiedPath = modifiedPath.replace(/\/\/+/g, "/")
  if (/^\/?$/.test(modifiedPath)) modifiedPath = "index"
  return { errors, derivedPath: modifiedPath }
}

/**
 * Checks the `{Model.field__subfield}` parts of a collection route's file path (as Gatsby's
 * isValidCollectionPathImplementation). Returns the error message, or undefined when it is valid.
 */
export function validateCollectionPath(filePath: string): string | undefined {
  for (const part of slash(filePath).split("/")) {
    if (!part.includes("{") && !part.includes("}")) continue
    const message = `Collection page builder encountered an error parsing the filepath. To use collection paths the schema to follow is {Model.field__subfield}. The problematic part is: ${part}.`
    const models = Array.from(part.matchAll(/\{([a-zA-Z_]\w*)./g), (m) => m[1]!)
    const fields = Array.from(part.matchAll(/.*?((?<=\w\.)[^}]*)}/g), (m) => m[1]!)
    if (!models.length || !fields.length || models.length !== fields.length) return message
    if (!models.every((m) => /^[a-zA-Z_]\w*$/.test(m))) return message
    if (!fields.every((f) => /^[a-zA-Z_][\w()]*$/.test(f))) return message
  }
  return undefined
}

/**
 * Checks the `filePath` argument of `gatsbyPath` (as Gatsby's validatePathQuery). Returns the error
 * message, or undefined when it is valid.
 */
export function validatePathQuery(filePath: string): string | undefined {
  if (!filePath.startsWith("/"))
    return `PageCreator: To query node "gatsbyPath" the "filePath" argument must be an absolute path, starting with a /\nPlease change this to: "/${filePath}"`
  if (/\.[a-z]+$/i.test(filePath))
    return `PageCreator: To query node "gatsbyPath" the "filePath" argument must omit the file extension\nPlease change ${filePath} to "${filePath.replace(/\.[a-z]+$/i, "")}"`
  if (filePath.includes("src/pages"))
    return `PageCreator: To query node "gatsbyPath" the "filePath" argument must omit the src/pages prefix.\nPlease change this to: "${filePath.replace(/\/?src\/pages\//, "")}"`
  if (filePath.endsWith("index"))
    return `PageCreator: To query node "gatsbyPath" the "filePath" argument must omit index.\nPlease change this to: "${filePath.replace(/index$/, "")}"`
  return undefined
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
  const state = {
    files: new Set<string>(),
    pathChecked: false,
    /** collection pages whose URL differs from Gatsby's: reported once the pages are created */
    slugChanges: [] as { file: string; oldPath: string; newPath: string }[],
    warned: new Set<string>(),
  }

  // A collection route's URL can differ from Gatsby's, which slugifies with
  // @sindresorhus/slugify 1.x: report the pages whose old URL has neither a page nor a redirect
  const reportSlugChanges = (reporter: any) => {
    const { pages, redirects, program } = store.getState()
    const trim = (p: string) => p.replace(/\/+$/, "") || "/"
    const taken = new Set([...pages.keys(), ...redirects.map((r) => r.fromPath)].map(trim))
    const lines: string[] = []
    for (const { file, oldPath, newPath } of state.slugChanges) {
      const key = `${oldPath} ${newPath}`
      if (taken.has(trim(oldPath)) || state.warned.has(key)) continue
      state.warned.add(key)
      lines.push(`  ${slash(path.relative(program.directory, file))}: ${oldPath} → ${newPath}`)
    }
    state.slugChanges = []
    if (!lines.length) return
    const shown = lines.slice(0, 20)
    if (lines.length > 20) shown.push(`  … and ${lines.length - 20} more`)
    reporter.warn(
      `${lines.length} collection route page${lines.length > 1 ? "s have" : " has"} another URL than in Gatsby:\n${shown.join("\n")}\n` +
        `goatly slugifies the values in collection routes with @sindresorhus/slugify 4.x, Gatsby with 1.x ("Don't" becomes "dont", not "don-t"; "APIs" becomes "apis", not "ap-is"). ` +
        `Links from gatsbyPath have the new URLs; links written by hand and links from other sites to the old URLs get a 404. ` +
        `Create a redirect from each old URL (createRedirect), or give the route a slug field. This warning leaves out old URLs that have a page or a redirect.`,
    )
  }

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
      async createPagesStatefully({ actions, reporter }: any) {
        // the default page creators of src/pages pass pathCheck: false, a configured one checks.
        // Only on the first run, as Gatsby: develop re-runs this when page files are added or
        // removed, and a pages directory that is removed then just has no pages
        if (!state.pathChecked && options.pathCheck !== false && !fs.existsSync(pagesPath)) {
          reporter.panic({
            context: {
              sourceMessage: `The path passed to gatsby-plugin-page-creator does not exist on your file system:\n${pagesPath}\nPlease pick a path to an existing directory.`,
            },
          })
        }
        state.pathChecked = true
        const files = await findPageFiles(pagesPath)
        state.files = new Set(files)
        for (const file of files) createFilePage(file, actions)
        // after every plugin's createPages: the site may create redirects for the old URLs there
        reportSlugChanges(reporter)
      },
      async createPages({ actions, graphql, reporter }: any) {
        const trailingSlash = store.getState().config.trailingSlash
        const files = await findPageFiles(pagesPath)
        state.slugChanges = []
        for (const filePath of files) {
          if (
            !filePath.includes("{") ||
            !validatePath(filePath) ||
            ignorePath(filePath, options.ignore)
          )
            continue
          const absolutePath = slash(path.join(pagesPath, filePath))
          const pathError = validateCollectionPath(filePath)
          if (pathError) {
            reporter.panicOnBuild({ context: { sourceMessage: `${pathError}\n${absolutePath}` } })
            continue
          }
          if (/\b(unstable_)?collectionGraphql\b/.test(fs.readFileSync(absolutePath, "utf8"))) {
            reporter.panicOnBuild({
              context: {
                sourceMessage: `The "collectionGraphql" (or "unstable_collectionGraphql") API was removed. Please use the "createPages" API instead to filter collection routes.\n${absolutePath}`,
              },
            })
          }
          const model = extractModel(filePath)
          if (!model) continue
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
          const missing: string[] = []
          for (const node of nodes) {
            const { derivedPath, errors } = derivePath(filePath, node, options.slugify as any)
            // a value the node doesn't have would leave "{Model.field}" in the URL: no page for it
            if (errors) {
              missing.push(String(node.id))
              continue
            }
            const createdPath = createPath(derivedPath, derivedPath.endsWith("/"), true)
            const pagePath = applyTrailingSlashOption(createdPath, trailingSlash)
            if (known.has(pagePath)) continue
            known.add(pagePath)
            const gatsbyPath = derivePath(filePath, node, options.slugify as any, undefined, true)
            if (gatsbyPath.derivedPath !== derivedPath) {
              const { derivedPath: old } = gatsbyPath
              state.slugChanges.push({
                file: absolutePath,
                oldPath: applyTrailingSlashOption(
                  createPath(old, old.endsWith("/"), true),
                  trailingSlash,
                ),
                newPath: pagePath,
              })
            }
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
          if (missing.length) {
            const ids = missing.slice(0, 5).join(", ") + (missing.length > 5 ? ", …" : "")
            reporter.panicOnBuild({
              context: {
                sourceMessage: `Could not find a value in the node for ${filePath}. Please make sure that the syntax is correct and supported.\nNo page was created for ${missing.length} node${missing.length > 1 ? "s" : ""} (id: ${ids}).`,
              },
            })
          }
        }
        // develop runs createPages again when data changes, but not createPagesStatefully
        if (state.pathChecked) reportSlugChanges(reporter)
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
              const queryError = validatePathQuery(String(filePath))
              if (queryError) throw new Error(queryError)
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
