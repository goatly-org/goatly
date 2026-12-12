import type { FileSystemNode } from "./index.js"

/**
 * The File (or Directory) node of a path. A file's digest is the SHA-256 of its content (32 hex
 * characters), kept in `cache` (if given) by modification time, inode and size.
 */
export function createFileNode(
  pathToFile: string,
  createNodeId: (input: string) => string,
  pluginOptions?: {
    name?: string
    path?: string
    /** @deprecated accepted for compatibility with gatsby-source-filesystem, and ignored */
    fastHash?: boolean
    [option: string]: unknown
  },
  cache?: {
    get(key: string): Promise<any>
    set(key: string, value: unknown): Promise<unknown>
  } | null,
): Promise<FileSystemNode>

declare const _default: { createFileNode: typeof createFileNode }
export default _default
