import type { Node } from "gatsby"

/**
 * The path of a page for a file (or a node a transformer made from one), from its path relative to
 * `basePath`: `src/pages/blog/post.md` → `/blog/post/`.
 * @see https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/#createfilepath
 */
export function createFilePath(args: CreateFilePathArgs): string

/** the content of a File node, as UTF-8 text */
export function loadNodeContent(fileNode: { absolutePath: string }): Promise<string>

export interface CreateFilePathArgs {
  node: Node
  getNode: Function
  basePath?: string
  trailingSlash?: boolean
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
  /** a digest from each file's modification time and inode instead of its content's MD5 */
  fastHash?: boolean
  /** globs, paths, regular expressions or functions of paths not to source */
  ignore?: Array<string | RegExp | ((path: string, stats?: import("node:fs").Stats) => boolean)>
}
