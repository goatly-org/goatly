import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createContentDigest, slash } from "gatsby/utils"
import { mediaType } from "./media-type"
import { prettyBytes } from "./pretty-bytes"

export interface FileNodeOptions {
  /** `sourceInstanceName` of the nodes */
  name?: string
  /** the directory that `relativePath` and `relativeDirectory` are relative to */
  path?: string
  /** a digest from the file's modification time and inode instead of its content's MD5 */
  fastHash?: boolean
  [option: string]: unknown
}

/** the part of goatly's plugin cache that this package uses */
export interface Cache {
  get(key: string): Promise<any>
  set(key: string, value: unknown): Promise<unknown>
}

export type CreateNodeId = (input: string) => string

/** files up to this size are read and hashed at once (larger ones are streamed) */
const WHOLE_FILE_MAX = 64 * 1024

const md5Hex: (data: Buffer) => string =
  typeof crypto.hash === "function"
    ? (data) => crypto.hash("md5", data)
    : (data) => crypto.createHash("md5").update(data).digest("hex")

/** the MD5 of a file's content, like gatsby-core-utils' md5File */
export async function md5File(file: string, size: number): Promise<string> {
  if (size <= WHOLE_FILE_MAX) return md5Hex(await fs.promises.readFile(file))
  const hash = crypto.createHash("md5")
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest("hex")
}

/** the MD5 of a small file, read synchronously: no thread pool round trips */
export function md5SmallFileSync(file: string): string {
  return md5Hex(fs.readFileSync(file))
}

export const isSmallFile = (stats: fs.Stats) => stats.isFile() && stats.size <= WHOLE_FILE_MAX

/** what `fastHash` uses as the digest, and the key of the MD5 in the cache otherwise */
export const statsKey = (stats: fs.Stats) => stats.mtimeMs.toString() + stats.ino.toString()

/** a Directory node's content digest */
export const directoryDigest = (stats: fs.Stats, absolutePath: string) =>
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
    modifiedTime: stats.mtime.toJSON(),
    accessTime: stats.atime.toJSON(),
    changeTime: stats.ctime.toJSON(),
    birthTime: stats.birthtime.toJSON(),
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
    atime: stats.atime.toJSON(),
    mtime: stats.mtime.toJSON(),
    ctime: stats.ctime.toJSON(),
    birthtime: stats.birthtime.toJSON(),
  }
}

/**
 * gatsby-source-filesystem's `createFileNode`: the node of a file or directory. Without `fastHash`
 * the digest is the MD5 of the file, kept in `cache` (if given) by modification time and inode.
 */
export async function createFileNode(
  pathToFile: string,
  createNodeId: CreateNodeId,
  pluginOptions: FileNodeOptions = {},
  cache: Cache | null = null,
): Promise<Record<string, any>> {
  const stats = await fs.promises.stat(slash(pathToFile))
  let contentDigest: string | undefined
  if (!stats.isDirectory()) {
    const key = statsKey(stats)
    if (pluginOptions.fastHash) contentDigest = key
    else {
      contentDigest = (cache && (await cache.get(key))) || undefined
      if (!contentDigest) {
        contentDigest = await md5File(slash(pathToFile), stats.size)
        if (cache) await cache.set(key, contentDigest)
      }
    }
  }
  return buildFileNode(pathToFile, stats, contentDigest, createNodeId, pluginOptions)
}
