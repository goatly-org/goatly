/**
 * The Node APIs of @goatly/image: gatsby-transformer-sharp's (ImageSharp nodes and their schema),
 * gatsby-plugin-sharp's (lazy images in develop, plugin options) and gatsby-plugin-image's
 * (StaticImage, the GATSBY___IMAGE flag), in one plugin.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { FileCache } from "./file-cache"
import { LazyImages, lazyImagesEnabled } from "./lazy"
import { setPluginOptions, state } from "./options"
import { publicDir, type Reporter } from "./processing"
import { enumTypes, inputTypes, objectTypes } from "./schema"
import { staticImagePlugin } from "./static-image/plugin"

/** the extensions of the files that get an ImageSharp node (gatsby-transformer-sharp's) */
export const supportedExtensions: Record<string, boolean> = {
  jpeg: true,
  jpg: true,
  png: true,
  webp: true,
  tif: true,
  tiff: true,
  avif: true,
}

/** the plugins this one replaces: both at once would define ImageSharp twice */
const REPLACED = [`gatsby-plugin-sharp`, `gatsby-transformer-sharp`, `gatsby-plugin-image`]

function packageName(dir: string | undefined): string | undefined {
  if (!dir) return undefined
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, `package.json`), `utf8`)).name
  } catch {
    return undefined
  }
}

export function onPreInit({
  store,
  reporter,
}: {
  store: any
  reporter: Reporter & { panic(m: string): never }
}) {
  const plugins: Array<{ name: string; resolve?: string }> =
    store?.getState?.().flattenedPlugins ?? []
  for (const plugin of plugins) {
    // (this package installed under one of their names, e.g. "gatsby-plugin-image": "npm:@goatly/image")
    if (!REPLACED.includes(plugin.name) || packageName(plugin.resolve) === `@goatly/image`) continue
    reporter.panic(
      `@goatly/image replaces ${plugin.name} (and ${REPLACED.filter((n) => n !== plugin.name).join(`, `)}): remove "${plugin.name}" from the plugins in gatsby-config.`,
    )
  }
}

export function pluginOptionsSchema({ Joi }: { Joi: any }) {
  return Joi.object({
    base64Width: Joi.number()
      .default(20)
      .description(`The width of the generated base64 preview image`),
    forceBase64Format: Joi.any()
      .valid(`png`, `jpg`, `webp`)
      .description(
        `Force a different format for the generated base64 image. Defaults to the same format as the input image`,
      ),
    useMozJpeg: Joi.boolean().description(
      `Use MozJPEG's settings for JPEGs (when libvips was built with MozJPEG). Defaults to false, unless \`process.env.GATSBY_JPEG_ENCODER\` === \`MOZJPEG\``,
    ),
    stripMetadata: Joi.boolean().default(true),
    defaultQuality: Joi.number().default(50),
    failOnError: Joi.boolean().default(true),
    failOn: Joi.any()
      .valid(`none`, `truncated`, `error`, `warning`)
      .default(`warning`)
      .description(`Level of sensitivity to invalid images`),
    defaults: Joi.object({
      formats: Joi.array().items(Joi.string().valid(`auto`, `png`, `jpg`, `webp`, `avif`)),
      placeholder: Joi.string().valid(`tracedSVG`, `dominantColor`, `blurred`, `none`),
      quality: Joi.number(),
      breakpoints: Joi.array().items(Joi.number()),
      backgroundColor: Joi.string(),
      transformOptions: Joi.object(),
      tracedSVGOptions: Joi.object(),
      blurredOptions: Joi.object(),
      jpgOptions: Joi.object(),
      pngOptions: Joi.object(),
      webpOptions: Joi.object(),
      avifOptions: Joi.object(),
    }).description(
      `Default options used by gatsby-plugin-image. \nSee https://gatsby.dev/plugin-image/#all-options`,
    ),
    checkSupportedExtensions: Joi.boolean()
      .default(true)
      .description(`Warn when childImageSharp is queried on files that aren't images`),
  })
}

/** .cache/caches/@goatly/image: downloaded remote images, the bundler's FileCache */
function pluginCacheDir(program: { cacheDir?: string; directory?: string } | undefined): string {
  return path.join(
    program?.cacheDir ?? path.join(program?.directory ?? process.cwd(), `.cache`),
    `caches`,
    `@goatly`,
    `image`,
  )
}

/** in every process (main, query workers, the bundler's): options, actions and the cache */
export function onPluginInit(
  { actions, cache, store }: { actions: any; cache: any; store: any },
  pluginOptions: Record<string, any>,
) {
  setPluginOptions(pluginOptions)
  const s = state()
  const program = store?.getState?.().program
  s.actions = actions
  // (the bundler's process: see FileCache)
  s.cache =
    process.env.GOATLY_BUNDLE_CHILD === `1`
      ? new FileCache(path.join(pluginCacheDir(program), `data`))
      : cache
  s.publicDir = program?.publicDir ?? s.publicDir
  if (lazyImagesEnabled()) s.lazy ??= new LazyImages(publicDir(), cache)
}

export function shouldOnCreateNode({ node }: { node: any }) {
  return node.internal.type === `File` && !!supportedExtensions[node.extension]
}

export function onCreateNode({
  node,
  actions,
  createNodeId,
}: {
  node: any
  actions: any
  createNodeId: (input: string) => string
}) {
  if (!shouldOnCreateNode({ node })) return
  const imageNode = {
    id: createNodeId(`${node.id} >> ImageSharp`),
    children: [],
    parent: node.id,
    internal: { contentDigest: `${node.internal.contentDigest}`, type: `ImageSharp` },
  }
  actions.createNode(imageNode)
  actions.createParentChildLink({ parent: node, child: imageNode })
}

export function createSchemaCustomization({
  actions,
  schema,
  pathPrefix,
  getNodeAndSavePathDependency,
  reporter,
}: {
  actions: any
  schema: any
  pathPrefix: string
  getNodeAndSavePathDependency: (id: string, path: string) => any
  reporter: Reporter
}) {
  actions.createTypes([
    ...enumTypes.map((type) => schema.buildEnumType(type)),
    ...inputTypes.map((type) => schema.buildInputObjectType(type)),
    ...objectTypes({ pathPrefix, reporter, getNodeAndSavePathDependency }).map((type) =>
      schema.buildObjectType(type),
    ),
  ])
}

export function createResolvers(
  {
    createResolvers,
    reporter,
  }: {
    createResolvers: (r: unknown, options?: { ignoreNonexistentTypes?: boolean }) => void
    reporter: Reporter
  },
  pluginOptions: Record<string, any> = {},
) {
  const { checkSupportedExtensions = true } = pluginOptions
  createResolvers(
    {
      File: {
        childImageSharp: {
          resolve: (parent: any, args: unknown, context: any, info: any) => {
            if (!supportedExtensions[parent.extension] && checkSupportedExtensions) {
              reporter.warn(
                `You can't use childImageSharp together with ${parent.name}.${parent.extension} — use publicURL instead. The childImageSharp portion of the query in this file will return null:\n${context.componentPath}`,
              )
            }
            return info.originalResolver(parent, args, context, info)
          },
        },
      },
      // (a site without File nodes, e.g. images only from Contentful: nothing to warn about)
    },
    { ignoreNonexistentTypes: true },
  )
}

/** the package's root, from dist/node/ or src/node/ (gatsby-plugin-image imports resolve to it) */
const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL(`../..`, import.meta.url)))

/**
 * goatly's Vite config API: StaticImage, the GATSBY___IMAGE flag of the components (styles come
 * from gatsby-ssr, not inline) and gatsby-plugin-image imports resolved to this package
 */
export function onCreateViteConfig(
  {
    stage,
    store,
    reporter,
    pathPrefix,
  }: { stage: string; store: any; reporter: Reporter; pathPrefix: string },
  pluginOptions: Record<string, any>,
) {
  setPluginOptions(pluginOptions)
  const program = store?.getState?.().program ?? {}
  if (program.publicDir) state().publicDir = program.publicDir
  const cacheDir = pluginCacheDir(program)
  return {
    define: { GATSBY___IMAGE: `true` },
    resolve: { alias: [{ find: /^gatsby-plugin-image$/, replacement: PACKAGE_ROOT }] },
    plugins: [
      staticImagePlugin({
        pathPrefix: pathPrefix ?? ``,
        reporter,
        cacheDir,
        direct: stage.startsWith(`build`),
      }),
    ],
  }
}

/** develop: lazy images are processed when requested (like gatsby-plugin-sharp) */
export function onCreateDevServer({ app, reporter }: { app: any; reporter: Reporter }) {
  const lazy = state().lazy as LazyImages | undefined
  if (!lazy) return
  const root = publicDir()
  app.use(async (req: any, _res: any, next: (e?: unknown) => void) => {
    if (req.method !== `GET` && req.method !== `HEAD`) return next()
    const pathname = String(req.url ?? ``).split(`?`)[0]!
    if (!pathname.startsWith(`/static/`)) return next()
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      return next()
    }
    const file = path.join(root, decoded)
    if (!file.startsWith(root + path.sep) || fs.existsSync(file)) return next()
    try {
      // (written now: the public/ files are served after this)
      await lazy.process(decoded)
    } catch (e) {
      reporter.error({ context: { sourceMessage: `Failed to process image ${decoded}` } }, e)
    }
    next()
  })
}
