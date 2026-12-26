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

// slugify 4.x costs about 8 µs per value (1.x, Gatsby's: 0.15 ms, as its transliterate built ~700
// regexes per call), and gatsbyPath slugifies the same values again on every page that lists them:
// cache the slugs per options object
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

function safeSlugify(value: unknown, options?: Record<string, unknown>, gatsby?: boolean) {
  return String(value)
    .split("/")
    .map((v) => cachedSlugify(gatsby ? asGatsbyReadsIt(v, options) : v, options))
    .join("/")
}

// Gatsby slugifies with @sindresorhus/slugify 1.x, goatly with 4.x. Two of the changes can be
// undone before 4.x slugifies a value, which gives Gatsby's slug: 4.x drops the apostrophe of a
// contraction ("dont", 1.x "don-t") and keeps a plural acronym together ("apis", 1.x "ap-is")
function asGatsbyReadsIt(value: string, options?: Record<string, unknown>): string {
  let v = value.replace(/([\p{L}\p{N}])['\u2019]([st])(?![\p{L}\p{N}])/giu, "$1 $2")
  if (options?.decamelize !== false) v = v.replace(/(\p{Lu})(\p{Lu}s)(?!\p{Ll})/gu, "$1 $2")
  return v
}

// The others are transliterations: the characters (code point ranges, hex) that 4.0.1 slugifies
// otherwise than 1.1.2, found by slugifying each character of the Basic Multilingual Plane between
// two letters with both versions. A value with one of them may have had another URL in Gatsby, as
// may one with a non-ASCII capital next to another capital (see below)
const CHANGED_CHARS = [
  "a2-a3 a5 a8-aa ae-af b2-b5 b7-ba bc-be c6 de 132 17f-183 186-18c 18e-19a 19d-19f 1a2-1a5 1a9 ",
  "1ab-1ae 1b1-1b7 1bf 1c4-217 21c-237 23a-240 243-244 246-249 24b-24f 253-254 256-257 259 25b 263 ",
  "283 28b 292 2b0-2ff 307 30c 30f 311 325 338 34f 358-35c 363-377 37a-37d 37f 384-385 387 392 398 ",
  "39e 3a8 3cf-3e1 3f0-400 402-403 405 408 40b 40d-40f 419 425-426 429-42a 42c 439 445-446 449 450 ",
  "452-453 455 458 45b 45d-481 483-48b 48d-48f 492-4bf 4c1-4ce 4d0-52f 552 559 560 582 588 591-5bd ",
  "5bf 5c1-5c2 5c4-5c5 5c7 610-61a 625 64b-64e 650-65f 66e-673 675-678 67a-67d 67f-680 683-684 687 ",
  "68a-690 695 699 6a4 6a6 6aa 6ad 6b1 6b3-6b5 6bb 6c2-6c3 6c5-6c8 6ca-6cb 6ce-6cf 6d3 6d5-6dc ",
  "6df-6e8 6ea-6ed 730-74a 7b1 7eb-7f5 7ff 818-819 897-89f 8c9-8e1 8e3-8ff 93c 94d 951-954 971 9bc ",
  "9cd 9f3 a3c a4d abc acd af1 afd-aff b3c b4d b55 bcd c3c c4d cbc ccd d3b-d3c d4d dca e3a e3f ",
  "e47-e4c e4e eba ec8-ecc f18-f19 f35 f37 f39 f3e-f3f f82-f84 f86-f87 fc6 1037 1039-103a 1063-1064 ",
  "1069-106d 1081-1085 1087-108d 108f 109a-109b 10a0-10c0 10e5 10e7 10f1-10f6 135d-135f 1714-1715 ",
  "1734 17c9-17d3 17dd 1939-193b 1a60 1a75-1a7c 1a7f 1ab0-1abe 1ac1-1acb 1acf-1add 1ae0-1aeb 1b34 ",
  "1b44 1b6b-1b73 1baa-1bab 1be6 1bf2-1bf3 1c36-1c37 1c78-1c7d 1c80-1c8a 1c90-1cb6 1cd0-1ce8 1ced ",
  "1cf4 1cf7-1cf9 1d26-1d2a 1d2c-1d6a 1d9b-1dbf 1dc4-1dcf 1df5-1e99 1e9b 1e9e 1f00-1f15 1f18-1f1d ",
  "1f20-1f45 1f48-1f4d 1f50-1f57 1f59 1f5b 1f5d 1f5f-1f70 1f72 1f74 1f76 1f78 1f7a 1f7c 1f80-1fb4 ",
  "1fb6-1fba 1fbc-1fbd 1fbf-1fc4 1fc6-1fc8 1fca 1fcc-1fd2 1fd6-1fda 1fdd-1fe2 1fe4-1fea 1fec-1fee ",
  "1ff2-1ff4 1ff6-1ff8 1ffa 1ffc-1ffe 2070-2071 2074-2079 207f-2089 2090-20a9 20ab-20ba 20bd 20bf ",
  "20d0-20f0 2100-2102 2105-2106 210a-210e 2110-2113 2115-2116 2119-211d 2120-2122 2124 2128 ",
  "212c-212d 212f-2131 2133-2134 2139 213b 2145-2149 2150-217f 2184 2189 2460-24ff 2776-2793 ",
  "2c60-2c76 2c78 2c7a 2c7c-2c7f 2cef-2cf1 2d00-2d25 2de0-2dff 2e2f 302a-302f 3099-309c 30fc ",
  "3250-325f 32b1-32bf 32cc-32cf 3371-337a 3380-3381 3383-338b 338e-3394 3396-339a 339c-33a6 ",
  "33a9-33ad 33b0-33b1 33b3-33b5 33b7-33bb 33bd-33bf 33c2-33c5 33c7-33dd 33ff a640-a64d a64f-a672 ",
  "a674-a67d a67f-a69d a6f0-a6f1 a700-a721 a726-a727 a732-a73d a740-a745 a748-a74b a74e-a759 ",
  "a75e-a761 a768-a76f a788-a78a a78e a790-a799 a7a0-a7aa a7ad a7b2 a7b8-a7b9 a7c4-a7ca a7cc-a7cd ",
  "a7f1-a7fa a806 a82c a8c4 a8e0-a8f1 a92b-a92e a953 a9b3 a9c0 a9e5 aa7b-aa7d aabf-aac2 aaf6 ",
  "ab5b-ab5f ab69-ab6b abec-abed fb00-fb06 fb13-fb17 fb1e fb50-fbb1 fbd3-fbe1 fbe4-fd3d fd50-fd8f ",
  "fd92-fdc7 fdf0-fdfc fe24-fe2f fe70-fe72 fe74 fe76-fe7b fe80-feac feae feb0-fefc ff10-ff19 ",
  "ff21-ff3a ff41-ff5a ff70 ff9e-ff9f ffe0-ffe1 ffe3 ffe5-ffe6",
].join("")
let changedChars: RegExp | undefined

function hasChangedChars(value: string): boolean {
  changedChars ??= new RegExp(
    `[${CHANGED_CHARS.split(" ")
      .map((r) => r.replace(/[\da-f]+/g, (h) => `\\u{${h}}`))
      .join("")}]`,
    "u",
  )
  return changedChars.test(value) || NON_ASCII_IN_CAPITALS.test(value)
}

// 1.x transliterates before it splits camel case, 4.x after: "ÜBERall" is "ue-be-rall" in 1.x and
// "uebe-rall" in 4.x
const NON_ASCII_IN_CAPITALS = /(?=[^\0-\x7f])\p{Lu}\p{Lu}|\p{Lu}(?=[^\0-\x7f])\p{Lu}/u

/** the field paths (period-delimited) that the `{…}` parts of a collection route read */
function collectionFieldKeys(filePath: string): string[] {
  return (filePath.match(/\{.*?\}/g) ?? []).map((slugPart) =>
    switchToPeriodDelimiters(extractFieldWithoutUnion(slugPart)[0]!),
  )
}

/**
 * `resolved`: field values resolved through the schema (gatsbyPath, as Gatsby's getFieldValue),
 * which take precedence over the raw node's values. `gatsby`: the path that Gatsby
 * (@sindresorhus/slugify 1.x) gives the page, as far as it can be known (`exact`).
 */
export function derivePath(
  filePath: string,
  node: any,
  slugifyOptions?: Record<string, unknown>,
  resolved?: Record<string, unknown>,
  gatsby?: boolean,
) {
  let errors = 0
  let exact = true
  let modifiedPath = removeFileExtension(filePath)
  const slugParts = filePath.match(/\{.*?\}/g) ?? []
  for (const slugPart of slugParts) {
    const key = switchToPeriodDelimiters(extractFieldWithoutUnion(slugPart)[0]!)
    const value = getValue(node?.nodes?.[0], key) ?? resolved?.[key] ?? getValue(node, key)
    if (value === undefined) {
      errors++
      continue
    }
    if (gatsby && hasChangedChars(String(value))) exact = false
    modifiedPath = modifiedPath.replace(slugPart, safeSlugify(value, slugifyOptions, gatsby))
  }
  modifiedPath = modifiedPath.replace(/\/\/+/g, "/")
  if (/^\/?$/.test(modifiedPath)) modifiedPath = "index"
  return { errors, derivedPath: modifiedPath, exact }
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
  const urlParts = urlPath.split("/")
  templateParts.forEach((part, i) => {
    if (!part.includes("{") || !part.includes("}")) return
    // (the text around the fields is matched as it is: file names may have `+`, `(` or `[`)
    const pattern = part
      .split(/\{.*?\}/)
      .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("(.+)")
    const match = urlParts[i]?.match(pattern)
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
    /** collection pages whose URL differs (or may differ) from Gatsby's: reported once the pages exist */
    slugChanges: [] as { file: string; oldPath?: string; newPath: string }[],
    warned: new Set<string>(),
  }

  // A collection route's URL can differ from Gatsby's, which slugifies with
  // @sindresorhus/slugify 1.x: report the pages whose old URL has neither a page nor a redirect, and
  // those whose old URL can't be known (oldPath undefined)
  const reportSlugChanges = (reporter: any) => {
    const { pages, redirects, program } = store.getState()
    const trim = (p: string) => p.replace(/\/+$/, "") || "/"
    const taken = new Set([...pages.keys(), ...redirects.map((r) => r.fromPath)].map(trim))
    const changed: string[] = []
    const unknown: string[] = []
    for (const { file, oldPath, newPath } of state.slugChanges) {
      const key = `${oldPath} ${newPath}`
      if ((oldPath && taken.has(trim(oldPath))) || state.warned.has(key)) continue
      state.warned.add(key)
      const name = slash(path.relative(program.directory, file))
      if (oldPath) changed.push(`  ${name}: ${oldPath} → ${newPath}`)
      else unknown.push(`  ${name}: ${newPath}`)
    }
    state.slugChanges = []
    const list = (lines: string[], max: number) =>
      [
        ...lines.slice(0, max),
        ...(lines.length > max ? [`  … and ${lines.length - max} more`] : []),
      ].join("\n")
    const pages_ = (n: number) => `${n} collection route page${n > 1 ? "s" : ""}`
    const why = `goatly slugifies the values in collection routes with @sindresorhus/slugify 4.x, Gatsby with 1.x.`
    const fix = `Links from gatsbyPath have the new URLs; links written by hand and links from other sites to the old URLs get a 404. Create a redirect from each old URL (createRedirect), or give the route a slug field.`
    if (changed.length)
      reporter.warn(
        `${pages_(changed.length)} ${changed.length > 1 ? "have" : "has"} another URL than in Gatsby:\n${list(changed, 20)}\n` +
          `${why} ("Don't" becomes "dont", not "don-t"; "APIs" becomes "apis", not "ap-is"). ${fix} This warning leaves out old URLs that have a page or a redirect.`,
      )
    if (unknown.length)
      reporter.warn(
        `${pages_(unknown.length)} may have another URL than in Gatsby:\n${list(unknown, 5)}\n` +
          `${why} Their values have letters or signs that 4.x transliterates otherwise (such as "х", "ц" and "€"), so the old URLs can't be worked out. ${fix}`,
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
            const gatsby = derivePath(filePath, node, options.slugify as any, undefined, true)
            if (!gatsby.exact || gatsby.derivedPath !== derivedPath) {
              const old = gatsby.derivedPath
              state.slugChanges.push({
                file: absolutePath,
                oldPath: gatsby.exact
                  ? applyTrailingSlashOption(
                      createPath(old, old.endsWith("/"), true),
                      trailingSlash,
                    )
                  : undefined,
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
