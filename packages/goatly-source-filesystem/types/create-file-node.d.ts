import type { FileSystemNode } from "./index.js"

/**
 * The File (or Directory) node of a path. Without `fastHash` its digest is the MD5 of the file,
 * kept in `cache` (if given) by modification time and inode.
 */
export function createFileNode(
  pathToFile: string,
  createNodeId: (input: string) => string,
  pluginOptions?: { name?: string; path?: string; fastHash?: boolean; [option: string]: unknown },
  cache?: {
    get(key: string): Promise<any>
    set(key: string, value: unknown): Promise<unknown>
  } | null,
): Promise<FileSystemNode>

declare const _default: { createFileNode: typeof createFileNode }
export default _default
