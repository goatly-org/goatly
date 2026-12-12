import fs from "node:fs"
import path from "node:path"
import { slash } from "gatsby/utils"
import { createFileNodeFromBuffer } from "./create-file-node-from-buffer"
import { createRemoteFileNode } from "./create-remote-file-node"
import { limitOpenFiles } from "./file-node"

interface Node {
  id: string
  parent?: string | null
  internal: { type: string }
  [field: string]: any
}

function findFileNode({ node, getNode }: { node: Node; getNode(id: string): Node | undefined }) {
  let fileNode = node
  let whileCount = 0
  while (
    fileNode.internal.type !== `File` &&
    fileNode.parent &&
    getNode(fileNode.parent) !== undefined &&
    whileCount < 101
  ) {
    fileNode = getNode(fileNode.parent)!
    whileCount += 1
    if (whileCount > 100)
      console.log(`It looks like you have a node that's set its parent as itself`, fileNode)
  }
  return fileNode
}

/**
 * The path of a page for a file (or a node a transformer made from one), from its path relative to
 * `basePath`: `src/pages/blog/post.md` → `/blog/post/` (gatsby-source-filesystem's createFilePath).
 */
export function createFilePath({
  node,
  getNode,
  basePath = `src/pages`,
  trailingSlash = true,
}: {
  node: Node
  getNode(id: string): Node | undefined
  basePath?: string
  trailingSlash?: boolean
}): string {
  const fileNode = findFileNode({ node, getNode })
  const relativePath = path.posix.relative(slash(basePath), slash(fileNode.relativePath))
  const { dir = ``, name } = path.parse(relativePath)
  const parsedName = name === `index` ? `` : name
  return path.posix.join(`/`, dir, parsedName, trailingSlash ? `/` : ``)
}

/** the content of a File node, for transformers (goatly's `loadNodeContent` calls it) */
export function loadNodeContent(fileNode: { absolutePath: string }): Promise<string> {
  return limitOpenFiles(() => fs.promises.readFile(fileNode.absolutePath, `utf-8`))
}

export { createFileNodeFromBuffer, createRemoteFileNode }

// (gatsby-source-filesystem is CommonJS: an `import` of it gives all of them)
export default { createFilePath, createRemoteFileNode, createFileNodeFromBuffer, loadNodeContent }
