import fs from "node:fs"
import path from "node:path"
import {
  buildFileNode,
  createFileNode,
  isSmallFile,
  md5File,
  md5SmallFileSync,
  statsKey,
  type Cache,
  type CreateNodeId,
  type FileNodeOptions,
} from "./create-file-node"
import { CODES, ERROR_MAP, prefixId } from "./errors"
import { createIgnoreMatcher, DEFAULT_IGNORES, type IsIgnored, type Matcher } from "./ignore"
import { semaphore } from "./limit"
import { walk, type Entry } from "./walk"

export interface PluginOptions extends FileNodeOptions {
  path: string
  ignore?: Matcher[]
}

/** the parts of the API arguments that this plugin uses */
interface SourceNodesArgs {
  actions: {
    createNode(node: Record<string, any>): unknown
    deleteNode(node: Record<string, any>): unknown
  }
  getNode(id: string): Record<string, any> | undefined
  createNodeId: CreateNodeId
  cache: Cache
  reporter: Reporter
  emitter?: { on(event: string, listener: (...args: any[]) => void): unknown }
}

interface Reporter {
  info(text: string): void
  error(...args: any[]): void
  panic(...args: any[]): never
  setErrorMap?(map: Record<string, unknown>): void
}

/**
 * The cache entry with the MD5 digests of the last sourcing of a directory: path -> [mtimeMs, ino,
 * size, md5]. One per directory, as all instances of the plugin share its cache.
 */
const digestsKey = (root: string) => `digests:${root}`
type Digest = [mtimeMs: number, ino: number, size: number, md5: string]
type Digests = Array<[path: string, digest: Digest]>

/** files sourced between two yields to the event loop (sourcing is synchronous otherwise) */
const CHUNK = 1000
/** large files (streamed) hashed at the same time */
const CONCURRENT_LARGE = 16

export function onPreInit({ reporter }: { reporter: Reporter }) {
  reporter.setErrorMap?.(ERROR_MAP)
}

export function pluginOptionsSchema({ Joi }: { Joi: any }) {
  return Joi.object({
    name: Joi.string(),
    path: Joi.string(),
    fastHash: Joi.boolean().default(false),
    ignore: Joi.array().items(Joi.string(), Joi.object().regex(), Joi.function()),
  })
}

export async function sourceNodes(api: SourceNodesArgs, pluginOptions: PluginOptions) {
  const { actions, createNodeId, cache, reporter } = api
  if (!fs.existsSync(pluginOptions.path)) {
    reporter.panic(`
The path passed to gatsby-source-filesystem does not exist on your file system:
${pluginOptions.path}
Please pick a path to an existing directory.
See docs here - https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/
      `)
  }
  // absolute paths are required to resolve images correctly
  if (!path.isAbsolute(pluginOptions.path))
    pluginOptions.path = path.resolve(process.cwd(), pluginOptions.path)
  const root = chokidarPath(pluginOptions.path)
  const isIgnored = createIgnoreMatcher([...DEFAULT_IGNORES, ...(pluginOptions.ignore ?? [])])

  // develop: watch first (without the first scan's events), so that no change is missed while
  // the files are sourced
  const watching =
    process.env.gatsby_executing_command === `develop`
      ? watch(api, pluginOptions, isIgnored)
      : undefined

  const previous = new Map<string, Digest>(
    pluginOptions.fastHash
      ? []
      : (((await cache.get(digestsKey(root))) as Digests | undefined) ?? []),
  )
  const digests: Digests = []
  /** whether a small file was hashed (or deleted while sourcing) */
  let hashed = false
  const large: Entry[] = []
  const create = (entry: Entry, contentDigest?: string) =>
    actions.createNode(
      buildFileNode(entry.path, entry.stats, contentDigest, createNodeId, pluginOptions),
    )
  const add = (entry: Entry, digest: Digest) => {
    digests.push([entry.path, digest])
    create(entry, digest[3])
  }
  const digest = ({ stats }: Entry, md5: string): Digest => [
    stats.mtimeMs,
    stats.ino,
    stats.size,
    md5,
  ]

  const entries = walk(root, isIgnored)
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % CHUNK === 0) await new Promise((resolve) => setImmediate(resolve))
    const entry = entries[i]!
    const { stats } = entry
    if (stats.isDirectory()) create(entry)
    else if (pluginOptions.fastHash) create(entry, statsKey(stats))
    else {
      const known = previous.get(entry.path)
      if (known && known[0] === stats.mtimeMs && known[1] === stats.ino && known[2] === stats.size)
        add(entry, known)
      else if (isSmallFile(stats)) {
        hashed = true
        let md5: string
        try {
          md5 = md5SmallFileSync(entry.path)
        } catch (e) {
          if (!deleted(e)) throw e
          continue
        }
        add(entry, digest(entry, md5))
      } else large.push(entry)
    }
  }
  const limit = semaphore(CONCURRENT_LARGE)
  await Promise.all(
    large.map((entry) =>
      limit(async () => {
        let md5: string
        try {
          md5 = await md5File(entry.path, entry.stats.size)
        } catch (e) {
          if (!deleted(e)) throw e
          return
        }
        add(entry, digest(entry, md5))
      }),
    ),
  )
  // (written only when they changed: a file hashed, deleted or added)
  const changed = hashed || large.length > 0 || digests.length !== previous.size
  if (!pluginOptions.fastHash && changed) await cache.set(digestsKey(root), digests)
  await watching
}

/** an error of a file deleted while it was sourced */
const deleted = (e: unknown) => (e as NodeJS.ErrnoException).code === `ENOENT`

/** chokidar 3's forward slashes, with a leading `//` kept (a network path) */
function toUnix(p: string): string {
  const str = p.replace(/\\/g, `/`)
  const unix = str.replace(/\/{2,}/g, `/`)
  return str.startsWith(`//`) ? `/${unix}` : unix
}

/**
 * The path of the directory as chokidar 3 reports it to gatsby-source-filesystem, which makes its
 * node's path and id: normalized (a trailing separator kept), with backslashes on Windows.
 */
function chokidarPath(p: string): string {
  const unix = toUnix(path.normalize(toUnix(p)))
  return process.platform === `win32` ? path.normalize(unix) : unix
}

/**
 * Keeps the nodes of `pluginOptions.path` up to date while goatly develop runs, like
 * gatsby-source-filesystem's watcher (chokidar 5 here). Resolves once the watcher is ready.
 */
async function watch(
  { actions, getNode, createNodeId, cache, reporter, emitter }: SourceNodesArgs,
  pluginOptions: PluginOptions,
  isIgnored: IsIgnored,
): Promise<void> {
  const { watch: chokidarWatch } = await import(`chokidar`)
  let bootstrapped = false
  emitter?.on(`BOOTSTRAP_FINISHED`, () => {
    bootstrapped = true
  })
  const log = (text: string) => {
    if (bootstrapped) reporter.info(text)
  }
  const upsert = (file: string, pathType: string, verb: string) =>
    createFileNode(file, createNodeId, pluginOptions, cache)
      .then((node) => {
        actions.createNode(node)
        log(`${verb} ${pathType} at ${file}`)
      })
      .catch((error: NodeJS.ErrnoException) => {
        // (deleted again before it was read: its unlink event follows)
        if (error.code !== `ENOENT`) reporter.error(error)
      })
  const remove = (file: string, pathType: string) => {
    const node = getNode(createNodeId(file))
    // tools write and delete temporary files right away: those may have no node
    if (node) actions.deleteNode(node)
    log(`deleted ${pathType} at ${file}`)
  }
  const watcher = chokidarWatch(pluginOptions.path, {
    ignored: isIgnored,
    ignoreInitial: true,
  })
  watcher
    .on(`add`, (file) => void upsert(file, `file`, `added`))
    .on(`change`, (file) => void upsert(file, `file`, `changed`))
    .on(`unlink`, (file) => remove(file, `file`))
    .on(`addDir`, (dir) => void upsert(dir, `directory`, `added`))
    .on(`unlinkDir`, (dir) => remove(dir, `directory`))
    .on(`error`, (error) => reporter.error(error))
  await new Promise<void>((resolve) => watcher.once(`ready`, () => resolve()))
}

/** where `publicURL` copies files: the site's public directory */
function publicDirectory(store: any): string {
  const directory = store?.getState?.()?.program?.directory
  return path.join(typeof directory === `string` && directory ? directory : process.cwd(), `public`)
}

/** the `publicURL` field of File nodes: copies the file to public/static and returns its URL */
export function setFieldsOnGraphQLNodeType({
  type,
  getNodeAndSavePathDependency,
  pathPrefix = ``,
  reporter,
  store,
}: {
  type: { name: string }
  getNodeAndSavePathDependency(id: string, path?: string): Record<string, any>
  pathPrefix?: string
  reporter: Reporter
  store?: unknown
}) {
  if (type.name !== `File`) return {}
  return {
    publicURL: {
      type: `String`,
      args: {},
      description: `Copy file to static directory and return public url to it`,
      resolve: (file: Record<string, any>, _args: unknown, context: { path?: string }) => {
        const details = getNodeAndSavePathDependency(file.id, context?.path)
        const fileName = `${file.internal.contentDigest}/${details.base}`
        const publicPath = path.join(publicDirectory(store), `static`, fileName)
        if (!fs.existsSync(publicPath)) {
          try {
            copyFile(details.absolutePath, publicPath)
          } catch (error) {
            reporter.panic(
              {
                id: prefixId(CODES.MissingResource),
                context: {
                  sourceMessage: `error copying file from ${details.absolutePath} to ${publicPath}`,
                },
              },
              error,
            )
          }
        }
        return `${pathPrefix}/static/${fileName}`
      },
    },
  }
}

/**
 * Copies a file (following links) through a temporary file renamed into place: query workers
 * that copy the same file at the same time never see a part of it.
 */
function copyFile(from: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  const tmp = `${to}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.copyFileSync(from, tmp)
    fs.renameSync(tmp, to)
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    // (Windows: another worker's copy is in place and open)
    if (!fs.existsSync(to)) throw error
  }
}
