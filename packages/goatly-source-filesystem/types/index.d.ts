import type { GatsbyCache, Node } from "gatsby"

/**
 * The path of a page for a file (or a node a transformer made from one), from its path relative to
 * `basePath`: `src/pages/blog/post.md` → `/blog/post/`.
 * @see https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/#createfilepath
 */
export function createFilePath(args: CreateFilePathArgs): string

/** the content of a File node, as UTF-8 text */
export function loadNodeContent(fileNode: { absolutePath: string }): Promise<string>

/**
 * Downloads a file into gatsby-source-filesystem's cache and creates its File node.
 * @see https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/#createremotefilenode
 */
export function createRemoteFileNode(args: CreateRemoteFileNodeArgs): Promise<FileSystemNode>

/**
 * Writes a buffer into gatsby-source-filesystem's cache and creates its File node.
 * @see https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/#createfilenodefrombuffer
 */
export function createFileNodeFromBuffer(
  args: CreateFileNodeFromBufferArgs,
): Promise<FileSystemNode>

/** (all of them, as `import` gives gatsby-source-filesystem's CommonJS exports) */
declare const _default: {
  createFilePath: typeof createFilePath
  createRemoteFileNode: typeof createRemoteFileNode
  createFileNodeFromBuffer: typeof createFileNodeFromBuffer
  loadNodeContent: typeof loadNodeContent
}
export default _default

export interface CreateFilePathArgs {
  node: Node
  getNode: Function
  basePath?: string
  trailingSlash?: boolean
}

export interface CreateRemoteFileNodeArgs {
  url: string
  cache?: GatsbyCache
  /** gatsby-source-filesystem's cache is used (not the caller's) when given */
  getCache?: Function
  createNode: Function
  createNodeId: Function
  parentNodeId?: string
  /** basic authentication */
  auth?: {
    htaccess_user: string
    htaccess_pass: string
  }
  httpHeaders?: object
  /** the file's extension (`.jpg`), default: the URL's, else the one its content tells */
  ext?: string
  /** the file's name without extension, default: the URL's */
  name?: string
}

export interface CreateFileNodeFromBufferArgs {
  buffer: Buffer
  cache?: GatsbyCache
  /** gatsby-source-filesystem's cache is used (not the caller's) when given */
  getCache?: Function
  createNode: Function
  createNodeId: Function
  parentNodeId?: string
  /** the buffer's identity, default: the MD5 of its content */
  hash?: string
  /** the file's extension (`.png`), default: the one its content tells, else `.bin` */
  ext?: string
  /** the file's name without extension, default: the hash */
  name?: string
}

export interface FileSystemNode extends Node {
  absolutePath: string
  accessTime: string
  birthTime: string
  changeTime: string
  extension: string
  modifiedTime: string
  prettySize: string
  relativeDirectory: string
  relativePath: string
  sourceInstanceName: string

  // parsed path
  base: string
  dir: string
  ext: string
  name: string
  root: string

  // stats
  atime: string
  atimeMs: number
  /** @deprecated Use `birthTime` instead */
  birthtime: string
  /** @deprecated Use `birthTime` instead */
  birthtimeMs: number
  blksize: number
  blocks: number
  ctime: string
  ctimeMs: number
  dev: number
  ino: number
  mode: number
  mtime: string
  mtimeMs: number
  nlink: number
  rdev: number
  size: number
  uid: number
}

export interface FileSystemConfig {
  resolve: "@goatly/source-filesystem" | "gatsby-source-filesystem"
  options: FileSystemOptions
}

/** @see https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/#options */
export interface FileSystemOptions {
  /** `sourceInstanceName` of the nodes, to tell sources apart in queries */
  name?: string
  /** the directory to source, absolute or relative to the site */
  path: string
  /**
   * @deprecated accepted for compatibility with gatsby-source-filesystem, and ignored: a file's
   * digest is the SHA-256 of its content, computed again only when the file changed
   */
  fastHash?: boolean
  /** globs, paths, regular expressions or functions of paths not to source */
  ignore?: Array<string | RegExp | ((path: string, stats?: import("node:fs").Stats) => boolean)>
}
