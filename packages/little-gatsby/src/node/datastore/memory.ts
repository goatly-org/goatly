import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import type { Node } from "../types"
import type { DataStore } from "./types"

export interface MemoryDataStoreOptions {
  /** directory where the node cache is persisted. Disable persistence by omitting it. */
  cacheDir?: string
}

/**
 * File format: a header and length-prefixed chunks of v8-serialized node arrays. Persisting and
 * loading never hold more than one chunk in a buffer (a single buffer for 400k nodes needs
 * gigabytes of extra memory).
 */
const CACHE_VERSION = 2
const MAGIC = "LGNODES"
const CHUNK_NODES = 2000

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
  /** node ids of a type in insertion order */
  getNodeIdsByType(typeName: string): string[] {
    return [...(this.byType.get(typeName)?.keys() ?? [])]
  }
  getNodeType(id: string): string | undefined {
    return this.nodes.get(id)?.internal.type
  }
  getNodeParent(id: string): string | null | undefined {
    const node = this.nodes.get(id)
    return node ? node.parent || null : undefined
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
    let handle: fs.promises.FileHandle | undefined
    try {
      handle = await fs.promises.open(this.file, "r")
      const header = Buffer.alloc(MAGIC.length + 4)
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      if (bytesRead < header.length || header.toString("latin1", 0, MAGIC.length) !== MAGIC)
        return false
      if (header.readUInt32LE(MAGIC.length) !== CACHE_VERSION) return false
      this.clear()
      let position = header.length
      const lengthBuf = Buffer.alloc(4)
      for (;;) {
        const r = await handle.read(lengthBuf, 0, 4, position)
        if (r.bytesRead === 0) break
        if (r.bytesRead < 4) throw new Error("truncated node cache")
        const length = lengthBuf.readUInt32LE(0)
        const chunk = Buffer.allocUnsafe(length)
        const c = await handle.read(chunk, 0, length, position + 4)
        if (c.bytesRead < length) throw new Error("truncated node cache")
        position += 4 + length
        for (const node of v8.deserialize(chunk) as Node[]) this.setNode(node)
      }
      return true
    } catch {
      this.clear()
      return false
    } finally {
      await handle?.close()
    }
  }

  async persist(): Promise<void> {
    if (!this.file) return
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
    // write to a temporary file first: a crash never leaves a half written cache behind
    const tmp = `${this.file}.${process.pid}.tmp`
    const handle = await fs.promises.open(tmp, "w")
    try {
      const header = Buffer.alloc(MAGIC.length + 4)
      header.write(MAGIC, 0, "latin1")
      header.writeUInt32LE(CACHE_VERSION, MAGIC.length)
      await handle.write(header)
      let chunk: Node[] = []
      const flush = async () => {
        if (!chunk.length) return
        const data = v8.serialize(chunk)
        const length = Buffer.alloc(4)
        length.writeUInt32LE(data.length, 0)
        await handle.writev([length, data])
        chunk = []
      }
      for (const node of this.nodes.values()) {
        chunk.push(node)
        if (chunk.length >= CHUNK_NODES) await flush()
      }
      await flush()
    } finally {
      await handle.close()
    }
    await fs.promises.rename(tmp, this.file)
  }
}

export function createMemoryDataStore(options?: MemoryDataStoreOptions): DataStore {
  return new MemoryDataStore(options)
}

/**
 * The in-memory datastore for gatsby-config, persisted in `.cache` (the default is the logfile
 * store): `export default { datastore: memoryDataStore() }`
 */
export function memoryDataStore() {
  return ({ cacheDir }: { cacheDir: string }) => new MemoryDataStore({ cacheDir })
}
