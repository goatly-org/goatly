import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createContentDigest, slash } from "gatsby/utils"
import { mediaType } from "./media-type"
import { prettyBytes } from "./pretty-bytes"
import { semaphore } from "./limit"

export interface FileNodeOptions {
  /** `sourceInstanceName` of the nodes */
  name?: string
  /** the directory that `relativePath` and `relativeDirectory` are relative to */
  path?: string
  /** accepted for compatibility with gatsby-source-filesystem, and ignored */
  fastHash?: boolean
  [option: string]: unknown
}

/** the part of goatly's plugin cache that this package uses */
export interface Cache {
  get(key: string): Promise<any>
  set(key: string, value: unknown): Promise<unknown>
}

export type CreateNodeId = (input: string) => string

/**
 * Files open at the same time when nodes are created or their content read (a plugin may ask for
 * thousands at once: gatsby-source-filesystem's graceful-fs waits when too many are open)
 */
export const limitOpenFiles = semaphore(64)

/** files up to this size are read and hashed at once (larger ones are streamed) */
const WHOLE_FILE_MAX = 64 * 1024

/**
 * The algorithm of File nodes' content digests: gatsby-source-filesystem's MD5 takes twice as long
 * on CPUs with SHA instructions. It versions the cache entries that keep digests: a new algorithm
 * never reads another's.
 */
export const DIGEST_ALGORITHM = "sha256"
/** hex characters of a digest that are kept: 128 bits, as long as an MD5 */
const DIGEST_LENGTH = 32

const hashHex: (data: Buffer) => string =
  typeof crypto.hash === "function"
    ? (data) => crypto.hash(DIGEST_ALGORITHM, data)
    : (data) => crypto.createHash(DIGEST_ALGORITHM).update(data).digest("hex")
const digestOf = (data: Buffer) => hashHex(data).slice(0, DIGEST_LENGTH)

/** the content digest of a file */
export async function hashFile(file: string, size: number): Promise<string> {
  if (size <= WHOLE_FILE_MAX) return digestOf(await fs.promises.readFile(file))
  const hash = crypto.createHash(DIGEST_ALGORITHM)
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest("hex").slice(0, DIGEST_LENGTH)
}

/** the content digest of a small file, read synchronously: no thread pool round trips */
export const hashSmallFileSync = (file: string): string => digestOf(fs.readFileSync(file))

export const isSmallFile = (stats: fs.Stats) => stats.isFile() && stats.size <= WHOLE_FILE_MAX

/** the cache key of a file's content digest */
export const statsKey = (stats: fs.Stats) =>
  `${DIGEST_ALGORITHM}:${stats.mtimeMs}:${stats.ino}:${stats.size}`

/** a Directory node's content digest */
const directoryDigest = (stats: fs.Stats, absolutePath: string) =>
  createContentDigest({ stats, absolutePath })

/**
 * The File or Directory node of a path, from its stats and (for a file) its content digest: the
 * same fields, in the same order, as gatsby-source-filesystem 5.16's create-file-node.js.
 */
export function buildFileNode(
  pathToFile: string,
  stats: fs.Stats,
  contentDigest: string | undefined,
  createNodeId: CreateNodeId,
  pluginOptions: FileNodeOptions = {},
): Record<string, any> {
  const slashed = slash(pathToFile)
  const parsedSlashed = path.parse(slashed)
  const slashedFile = {
    ...parsedSlashed,
    absolutePath: slashed,
    relativeDirectory: slash(path.relative(pluginOptions.path || process.cwd(), parsedSlashed.dir)),
  }
  const mtime = stats.mtime.toJSON()
  const atime = stats.atime.toJSON()
  const ctime = stats.ctime.toJSON()
  const birthtime = stats.birthtime.toJSON()
  const internal = stats.isDirectory()
    ? {
        contentDigest: directoryDigest(stats, slashed),
        type: `Directory`,
        description: `Directory "${path.relative(process.cwd(), slashed)}"`,
      }
    : {
        contentDigest: contentDigest!,
        type: `File`,
        mediaType: mediaType(slashedFile.ext),
        description: `File "${path.relative(process.cwd(), slashed)}"`,
      }
  return {
    id: createNodeId(pathToFile),
    children: [],
    parent: null,
    internal,
    sourceInstanceName: pluginOptions.name || `__PROGRAMMATIC__`,
    relativePath: slash(
      path.relative(pluginOptions.path || process.cwd(), slashedFile.absolutePath),
    ),
    extension: slashedFile.ext.slice(1).toLowerCase(),
    prettySize: prettyBytes(stats.size),
    modifiedTime: mtime,
    accessTime: atime,
    changeTime: ctime,
    birthTime: birthtime,
    ...slashedFile,
    dev: stats.dev,
    mode: stats.mode,
    nlink: stats.nlink,
    uid: stats.uid,
    rdev: stats.rdev,
    blksize: stats.blksize,
    ino: stats.ino,
    size: stats.size,
    blocks: stats.blocks,
    atimeMs: stats.atimeMs,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    birthtimeMs: stats.birthtimeMs,
    atime,
    mtime,
    ctime,
    birthtime,
  }
}
