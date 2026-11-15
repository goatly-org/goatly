import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import type { Node } from "../types"
import type { DataStore } from "./types"

export interface MemoryDataStoreOptions {
  /** directory where the node cache is persisted. Disable persistence by omitting it. */
  cacheDir?: string
}

const CACHE_VERSION = 1

export class MemoryDataStore implements DataStore {
  readonly name = "memory"
  private nodes = new Map<string, Node>()
  private byType = new Map<string, Map<string, Node>>()
  private readonly file?: string

  constructor(options: MemoryDataStoreOptions = {}) {
    if (options.cacheDir) this.file = path.join(options.cacheDir, "data", "nodes.v8")
  }

  getNode(id: string) {
    return this.nodes.get(id)
  }
  getTypes() {
    return [...this.byType.keys()].filter((t) => (this.byType.get(t)?.size ?? 0) > 0)
  }
  countNodes(typeName?: string) {
    if (!typeName) return this.nodes.size
    return this.byType.get(typeName)?.size ?? 0
  }
  getNodes() {
    return [...this.nodes.values()]
  }
  getNodesByType(typeName: string) {
    const m = this.byType.get(typeName)
    return m ? [...m.values()] : []
  }
  iterateNodes() {
    return this.nodes.values()
  }
  iterateNodesByType(typeName: string): Iterable<Node> {
    return this.byType.get(typeName)?.values() ?? []
  }
  setNode(node: Node, oldNode?: Node) {
    if (oldNode && oldNode.internal.type !== node.internal.type) {
      this.byType.get(oldNode.internal.type)?.delete(oldNode.id)
    }
    this.nodes.set(node.id, node)
    let m = this.byType.get(node.internal.type)
    if (!m) {
      m = new Map()
      this.byType.set(node.internal.type, m)
    }
    m.set(node.id, node)
  }
  deleteNode(node: Node) {
    const existing = this.nodes.get(node.id)
    if (!existing) return
    this.nodes.delete(node.id)
    this.byType.get(existing.internal.type)?.delete(node.id)
  }
  async ready() {}
  clear() {
    this.nodes.clear()
    this.byType.clear()
  }

  async load(): Promise<boolean> {
    if (!this.file) return false
    try {
      const buf = await fs.promises.readFile(this.file)
      const data = v8.deserialize(buf) as { version: number; nodes: Node[] }
      if (data.version !== CACHE_VERSION) return false
      this.clear()
      for (const node of data.nodes) this.setNode(node)
      return true
    } catch {
      return false
    }
  }

  async persist(): Promise<void> {
    if (!this.file) return
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
    const buf = v8.serialize({ version: CACHE_VERSION, nodes: [...this.nodes.values()] })
    await fs.promises.writeFile(this.file, buf)
  }
}

export function createMemoryDataStore(options?: MemoryDataStoreOptions): DataStore {
  return new MemoryDataStore(options)
}
