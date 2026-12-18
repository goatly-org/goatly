import fs from "node:fs"
import path from "node:path"
import { createFileNode } from "./create-file-node"
import {
  buildFileNode,
  DIGEST_ALGORITHM,
  hashFile,
  hashSmallFileSync,
  isSmallFile,
  type Cache,
  type CreateNodeId,
  type FileNodeOptions,
} from "./file-node"
import { ERROR_MAP } from "./errors"
import {
  createIgnoreMatcher,
  DEFAULT_IGNORES,
  toUnix,
  type IgnoreMatcher,
  type Matcher,
} from "./ignore"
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
 * The cache entry with the content digests of the last sourcing of a directory: path -> [mtimeMs,
 * ino, size, digest]. One per directory, as all instances of the plugin share its cache.
 */
const digestsKey = (root: string) => `digests:${DIGEST_ALGORITHM}:${root}`
type Digest = [mtimeMs: number, ino: number, size: number, contentDigest: string]
type Digests = Array<[path: string, digest: Digest]>

/** files sourced between two yields to the event loop (sourcing is synchronous otherwise) */
const CHUNK = 1000
/** large files (streamed) hashed at the same time */
const CONCURRENT_LARGE = 16

export function onPreInit({ reporter }: { reporter: Reporter }, pluginOptions?: FileNodeOptions) {
  reporter.setErrorMap?.(ERROR_MAP)
  if (pluginOptions?.fastHash !== undefined) {
    const of = pluginOptions.name ? ` of "${pluginOptions.name}"` : ``
    reporter.info(
      `@goatly/source-filesystem ignores the "fastHash" option${of}: it hashes only the files that changed since the last build. You can remove the option.`,
    )
  }
}

export function pluginOptionsSchema({ Joi }: { Joi: any }) {
  return Joi.object({
    name: Joi.string(),
    path: Joi.string(),
    // (accepted for compatibility, and ignored)
    fastHash: Joi.boolean(),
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

  // develop: a watcher that is ready before the files are sourced, so that no change is missed;
  // what it sees while they are is handled after them
  const watcher =
    process.env.gatsby_executing_command === `develop`
      ? await watch(api, pluginOptions, isIgnored)
      : undefined

  const previous = new Map<string, Digest>(
    ((await cache.get(digestsKey(root))) as Digests | undefined) ?? [],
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
  const digest = ({ stats }: Entry, contentDigest: string): Digest => [
    stats.mtimeMs,
    stats.ino,
    stats.size,
    contentDigest,
  ]

  const entries = walk(root, isIgnored)
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % CHUNK === 0) await new Promise((resolve) => setImmediate(resolve))
    const entry = entries[i]!
    const { stats } = entry
    if (stats.isDirectory()) {
      create(entry)
      continue
    }
    const known = previous.get(entry.path)
    if (known && known[0] === stats.mtimeMs && known[1] === stats.ino && known[2] === stats.size)
      add(entry, known)
    else if (isSmallFile(stats)) {
      hashed = true
      let hash: string
      try {
        hash = hashSmallFileSync(entry.path)
      } catch (e) {
        if (!deleted(e)) throw e
        continue
      }
      add(entry, digest(entry, hash))
    } else large.push(entry)
  }
  const limit = semaphore(CONCURRENT_LARGE)
  await Promise.all(
    large.map((entry) =>
      limit(async () => {
        let hash: string
        try {
          hash = await hashFile(entry.path, entry.stats.size)
        } catch (e) {
          if (!deleted(e)) throw e
          return
        }
        add(entry, digest(entry, hash))
      }),
    ),
  )
  // (written only when they changed: a file hashed, deleted or added)
  const changed = hashed || large.length > 0 || digests.length !== previous.size
  if (changed) await cache.set(digestsKey(root), digests)
  await watcher?.flush()
}

/** an error of a file deleted while it was sourced */
const deleted = (e: unknown) => (e as NodeJS.ErrnoException).code === `ENOENT`

/**
 * The path of the directory as chokidar 3 reports it to gatsby-source-filesystem, which makes its
 * node's path and id: normalized (a trailing separator kept), with backslashes on Windows.
 */
function chokidarPath(p: string): string {
  const unix = toUnix(path.normalize(toUnix(p)))
  return process.platform === `win32` ? path.normalize(unix) : unix
}

interface PathEvent {
  op: `upsert` | `delete`
  path: string
}

/**
 * Keeps the nodes of `pluginOptions.path` up to date while goatly develop runs, like
 * gatsby-source-filesystem's watcher (chokidar 6 here). Resolves once the watcher is ready, with
 * `flush`: handles the events that came while the files were sourced, in order, then each one as
 * it comes (as gatsby-source-filesystem handles those of chokidar 3's first scan).
 */
async function watch(
  { actions, getNode, createNodeId, cache, reporter, emitter }: SourceNodesArgs,
  pluginOptions: PluginOptions,
  isIgnored: IgnoreMatcher,
): Promise<{ flush(): Promise<void> }> {
  const { watch: chokidarWatch } = await import(`chokidar`)
  let bootstrapped = false
  emitter?.on(`BOOTSTRAP_FINISHED`, () => {
    bootstrapped = true
  })
  const handle = ({ op, path: file }: PathEvent): Promise<void> | void => {
    if (op === `upsert`)
      return createFileNode(file, createNodeId, pluginOptions, cache).then(
        (node) => void actions.createNode(node),
        (error) => reporter.error(error),
      )
    const node = getNode(createNodeId(file))
    // tools write and delete temporary files right away: those may have no node
    if (node) actions.deleteNode(node)
  }
  let queue: PathEvent[] | undefined = []
  const on = (op: PathEvent[`op`], pathType: string, verb: string) => (file: string) => {
    if (queue) return void queue.push({ op, path: file })
    if (bootstrapped) reporter.info(`${verb} ${pathType} at ${file}`)
    void handle({ op, path: file })
  }
  const watcher = chokidarWatch(pluginOptions.path, {
    ignored: isIgnored,
    ignoreInitial: true,
  })
  watcher
    .on(`add`, on(`upsert`, `file`, `added`))
    .on(`change`, on(`upsert`, `file`, `changed`))
    .on(`unlink`, on(`delete`, `file`, `deleted`))
    .on(`addDir`, on(`upsert`, `directory`, `added`))
    .on(`unlinkDir`, on(`delete`, `directory`, `deleted`))
    .on(`error`, (error) => reporter.error(error))
  await new Promise<void>((resolve) => watcher.once(`ready`, () => resolve()))
  return {
    async flush() {
      // (events that come meanwhile join the queue: an add before a later change of the file)
      for (const event of queue!) await handle(event)
      queue = undefined
    },
  }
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
  store,
}: {
  type: { name: string }
  getNodeAndSavePathDependency(id: string, path?: string): Record<string, any>
  pathPrefix?: string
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
        // (a copy that fails fails the query, as in gatsby-source-filesystem: develop goes on)
        if (!fs.existsSync(publicPath)) copyFile(details.absolutePath, publicPath)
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
