import { createHash } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MagicString } from "magic-string"
import type { ParseResult, ParserOptions, Plugin } from "vite"
import { generateImageDataWithJobs, type ImageDataArgs } from "../image-data"
import { digest, type ImageFile, type Reporter } from "../processing"
import { findStaticImages, IMAGE_MODULES, type FoundImage } from "./evaluate"

type ParseSync = (filename: string, code: string, options?: ParserOptions) => ParseResult
let parseSync: ParseSync | undefined

/**
 * oxc's parser as compiled into the rolldown that Vite runs (as goatly does): goatly's Vite, found
 * from goatly (`gatsby`, a peer dependency), as this package doesn't depend on Vite itself (a strict
 * install such as pnpm's would not let it find one)
 */
function parse(file: string, code: string): ParseResult {
  parseSync ??= (() => {
    const goatly = createRequire(createRequire(import.meta.url).resolve(`gatsby/package.json`))
    return (
      createRequire(goatly.resolve(`vite/package.json`))(`rolldown/utils`) as {
        parseSync: ParseSync
      }
    ).parseSync
  })()
  const ext = path.extname(file).toLowerCase()
  const lang =
    ext === `.tsx` ? `tsx` : ext === `.ts` || ext === `.mts` || ext === `.cts` ? `ts` : `jsx`
  return parseSync(file, code, { lang, sourceType: `module` } as ParserOptions)
}

export interface StaticImagePluginOptions {
  pathPrefix: string
  reporter: Reporter
  /** where remote images are downloaded to */
  cacheDir: string
  /** process the images during the transform (builds), instead of lazily or as jobs */
  direct: boolean
}

const slash = (p: string) => p.replace(/\\/g, `/`)

/** this package's own files mention StaticImage too */
const OWN_DIR = slash(path.resolve(path.dirname(fileURLToPath(import.meta.url)), `..`, `..`))

const isRemote = (src: string) => src.startsWith(`http://`) || src.startsWith(`https://`)

const fileDigests = new Map<string, { key: string; digest: Promise<string> }>()

/** the md5 of a file (as a File node's contentDigest), kept while its size and mtime stay */
async function contentDigest(file: string): Promise<string> {
  const stat = await fs.promises.stat(file)
  const key = `${stat.size}:${stat.mtimeMs}`
  const cached = fileDigests.get(file)
  if (cached?.key === key) return cached.digest
  const promise = fs.promises
    .readFile(file)
    .then((buffer) => createHash(`md5`).update(buffer).digest(`hex`))
  fileDigests.set(file, { key, digest: promise })
  return promise
}

const REMOTE_TYPES: Record<string, string> = {
  "image/png": `.png`,
  "image/jpeg": `.jpg`,
  "image/webp": `.webp`,
  "image/avif": `.avif`,
}
const downloads = new Map<string, Promise<string>>()

/** a remote image, downloaded once into the cache (gatsby-plugin-image uses createRemoteFileNode) */
function download(url: string, cacheDir: string): Promise<string> {
  let promise = downloads.get(url)
  if (!promise) {
    promise = (async () => {
      const dir = path.join(cacheDir, `remote`)
      const base = digest(url)
      const existing = fs.existsSync(dir)
        ? fs.readdirSync(dir).find((f) => f.startsWith(`${base}.`) && !f.endsWith(`.tmp`))
        : undefined
      if (existing) return path.join(dir, existing)
      const response = await fetch(url)
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
      const type = (response.headers.get(`content-type`) ?? ``).split(`;`)[0]!.trim()
      const ext = REMOTE_TYPES[type]
      if (!ext) {
        throw new Error(
          `The file loaded from ${url} is not a valid image type. Found "${type || `unknown`}"`,
        )
      }
      await fs.promises.mkdir(dir, { recursive: true })
      const file = path.join(dir, `${base}${ext}`)
      const tmp = `${file}.${process.pid}.tmp`
      await fs.promises.writeFile(tmp, Buffer.from(await response.arrayBuffer()))
      try {
        await fs.promises.rename(tmp, file)
      } catch (e) {
        await fs.promises.rm(tmp, { force: true })
        if (!fs.existsSync(file)) throw e
      }
      return file
    })()
    downloads.set(url, promise)
    promise.catch(() => downloads.delete(url))
  }
  return promise
}

async function imageFile(absolutePath: string, displayName: string): Promise<ImageFile> {
  const parsed = path.parse(displayName)
  return {
    absolutePath,
    name: parsed.name,
    extension: path.extname(absolutePath).slice(1).toLowerCase(),
    base: parsed.base,
    relativePath: displayName,
    internal: { contentDigest: await contentDigest(absolutePath) },
  }
}

const results = new Map<string, Promise<{ data?: unknown; error?: string; watch?: string }>>()

/**
 * The image data of a StaticImage: its images processed (or queued), the data kept by its props
 * and source for the other transforms of the build (the client's and the server's)
 */
function imageData(
  image: FoundImage,
  sourceFile: string,
  options: StaticImagePluginOptions,
): Promise<{ data?: unknown; error?: string; watch?: string }> {
  const { src, ...args } = image.props
  return (async () => {
    if (typeof src !== `string` || !src) {
      return { error: `Missing StaticImage "src" in ${sourceFile}.` }
    }
    let absolutePath: string
    let watch: string | undefined
    if (isRemote(src)) {
      try {
        absolutePath = await download(src, options.cacheDir)
      } catch (e) {
        return { error: `Error loading image ${src}: ${(e as Error).message}` }
      }
    } else {
      absolutePath = path.resolve(path.dirname(sourceFile), src)
      watch = absolutePath
      if (!fs.existsSync(absolutePath)) {
        return {
          error: `Could not find image "${src}" in "${sourceFile}". Looked for ${absolutePath}.`,
          watch,
        }
      }
    }
    const file = await imageFile(absolutePath, isRemote(src) ? path.basename(absolutePath) : src)
    const key = digest({ args, digest: file.internal.contentDigest, path: absolutePath })
    let result = results.get(key)
    if (!result) {
      result = (async () => {
        try {
          const { imageData: data, finished } = await generateImageDataWithJobs({
            file,
            args: args as ImageDataArgs,
            pathPrefix: options.pathPrefix,
            reporter: options.reporter,
            mode: options.direct ? `direct` : `auto`,
          })
          await finished
          if (!data) return { error: `Could not process image ${src}` }
          return { data }
        } catch (e) {
          return { error: `Error processing image ${src}. \n${(e as Error).message}` }
        }
      })()
      results.set(key, result)
    }
    return { ...(await result), watch }
  })()
}

/**
 * StaticImage without Babel: gives each `<StaticImage>` (imported from gatsby-plugin-image or
 * @goatly/image) the image data of its props as an `__imageData` prop, or an `__error` prop that
 * the component shows. The images are processed when the module is transformed: at once in a
 * build, when the browser requests them in develop.
 */
export function staticImagePlugin(options: StaticImagePluginOptions): Plugin {
  const importRe = new RegExp(
    `["'](${[...IMAGE_MODULES].map((m) => m.replace(/[/]/g, `\\/`)).join(`|`)})["']`,
  )
  return {
    name: `goatly-image:static-image`,
    enforce: `pre`,
    transform: {
      // before goatly's plugin (also enforce: pre), which compiles the JSX of .js files
      order: `pre`,
      filter: { id: /\.(m?[jt]sx?|[mc]ts|cjs)(\?|$)/, code: `StaticImage` },
      async handler(code, id) {
        const file = id.split(`?`)[0]!
        if (slash(file).startsWith(`${OWN_DIR}/`) || !importRe.test(code)) return null
        let images: FoundImage[]
        try {
          images = findStaticImages(parse(file, code).program as any)
        } catch {
          // (left to the transforms after this one, which report syntax errors)
          return null
        }
        if (!images.length) return null
        const s = new MagicString(code)
        await Promise.all(
          images.map(async (image) => {
            const messages: string[] = []
            if (image.unresolved.length) {
              messages.push(
                `Could not find values for the following props at build time: ${image.unresolved.join(`, `)}`,
              )
            }
            const result = await imageData(image, file, options)
            if (result.watch) this.addWatchFile(result.watch)
            if (result.error) messages.push(result.error)
            for (const message of messages) this.warn(`[StaticImage] ${message}`)
            let attrs = ``
            if (messages.length) attrs += ` __error={${JSON.stringify(messages.join(`\n`))}}`
            if (result.data) attrs += ` __imageData={${JSON.stringify(result.data)}}`
            s.appendLeft(image.insertAt, attrs)
          }),
        )
        return { code: s.toString(), map: s.generateMap({ hires: `boundary`, source: file }) }
      },
    },
  }
}
