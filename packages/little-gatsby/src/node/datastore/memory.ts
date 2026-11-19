import fs from "node:fs"
import path from "node:path"
import type { Node } from "../types"
import {
  createMemoryNodeCodec,
  createSelfContainedNodeCodec,
  encodeReused,
  StringPool,
} from "./codec"
import type { DataStore } from "./types"

export interface MemoryDataStoreOptions {
  /** directory where the node cache is persisted. Disable persistence by omitting it. */
  cacheDir?: string
}

/**
 * File format: a header and length-prefixed chunks of node arrays, each encoded by itself with the
 * nodes' codec (see `./codec`). Persisting and loading never hold more than one chunk in a buffer
 * (a single buffer for 400k nodes needs gigabytes of extra memory).
 */
const CACHE_VERSION = 3
const MAGIC = "LGNODES"
const CHUNK_NODES = 2000
const FILE = "nodes.msgpack"
/** the file of earlier versions (v8-serialized chunks) */
const OLD_FILE = "nodes.v8"

/**
 * All nodes in memory. A node is stored as it comes back from the nodes' codec (encoded and decoded
 * again), so its values are the same as in the other datastores, and changing the object passed
 * to `setNode()` afterwards does not change the stored node.
 */
export class MemoryDataStore implements DataStore {
  readonly name = "memory"
  private nodes = new Map<string, Node>()
  private byType = new Map<string, Map<string, Node>>()
  private readonly file?: string
  private readonly codec = createMemoryNodeCodec()
  /** one copy of each short string of the nodes */
  private readonly strings = new StringPool()

  constructor(options: MemoryDataStoreOptions = {}) {
    if (options.cacheDir) this.file = path.join(options.cacheDir, "data", FILE)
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
    let stored: Node
    try {
      stored = this.strings.intern(this.codec.unpack(encodeReused(this.codec, node)) as Node)
    } catch (e) {
      throw new Error(
        `The memory datastore could not serialize node "${node.id}" (${node.internal.type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
    if (oldNode && oldNode.id !== node.id) this.deleteNode(oldNode)
    // (keyed by the caller's id: the decoded one can be a slice of a larger string)
    this.store(stored, node.id)
  }
  /** a node as the codec returns it */
  private store(node: Node, id: string) {
    const type = node.internal.type
    const previous = this.nodes.get(id)
    // a new type: stored as a new node (the end of the insertion order, like in the other stores)
    if (previous && previous.internal.type !== type) this.deleteNode(previous)
    this.nodes.set(id, node)
    let m = this.byType.get(type)
    if (!m) {
      m = new Map()
      this.byType.set(type, m)
    }
    m.set(id, node)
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
      const codec = createSelfContainedNodeCodec()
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
        // (decoded nodes are stored as they are: the codec's values already; keyed by a flat copy
        // of the id, the decoded one can be a slice of a larger string)
        for (const node of codec.unpack(chunk) as Node[])
          this.store(this.strings.intern(node), Buffer.from(node.id).toString())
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
      const codec = createSelfContainedNodeCodec()
      let chunk: Node[] = []
      const flush = async () => {
        if (!chunk.length) return
        // (a buffer of its own: other code can encode while the write is awaited, and msgpackr's
        // reused output buffer is shared by all its codecs)
        const data = codec.pack(chunk)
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
    await fs.promises.rm(path.join(path.dirname(this.file), OLD_FILE), { force: true })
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
