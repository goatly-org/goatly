import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads"
import { Packr } from "msgpackr"
import { Arena } from "./arena"
import { NodeCache } from "./cache"

/**
 * A node datastore for little-gatsby (`datastore` in gatsby-config) that query workers share
 * without copying.
 *
 * Nodes are msgpack-encoded (msgpackr with shared record structures: several times faster to
 * decode than `v8.deserialize`) into SharedArrayBuffer segments. Every thread decodes the nodes it
 * reads on demand and keeps recently used ones in a cache. Query workers attach to the main
 * thread's segments instead of loading a copy of all nodes, and persisting only appends the bytes
 * written since the last persist.
 */

/** Gatsby node (structural – no dependency on little-gatsby's types at runtime) */
export interface Node {
  id: string
  parent: string | null
  children: string[]
  internal: {
    type: string
    contentDigest: string
    owner?: string
    counter?: number
    [k: string]: unknown
  }
  [key: string]: unknown
}

export interface SharedMemoryDataStoreOptions {
  /** directory of the persisted nodes (default: `<cacheDir>/data/shared-memory`) */
  dir?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
}

/** a msgpackr record structure (the keys of an object shape) */
type Structure = {}

/** on-disk and in-memory format version (an index of another version is not restored) */
const FORMAT_VERSION = 1
const MAGIC = "LGSHM"
const FLUSH_EVERY = 1000
/** address of a node that has not been written to the arena yet */
const PENDING = -1
/** compact when superseded records take this much (bytes) … */
const COMPACT_MIN_BYTES = 64 * 1024 * 1024
/** … and this share of the arena (persist: a quarter, while writing: half) */
const COMPACT_SHARE_PERSIST = 0.25
const COMPACT_SHARE_WRITE = 0.5

/** what persist() publishes for worker threads (a SharedArrayBuffer is passed without a copy) */
interface Snapshot {
  version: number
  segments: SharedArrayBuffer[]
  lengths: number[]
  /** record addresses of all nodes in insertion order */
  addresses: Float64Array
  types: string[]
  structures: Structure[]
  maxCounter: number
}

/** the persisted index (`<dir>/index`) */
interface IndexFile extends Omit<Snapshot, "segments"> {
  /** the data file holding the segments' bytes, one after the other (`<dir>/data-<id>`) */
  dataId: string
}

const parentOf = (node: Node) => (typeof node.parent === "string" && node.parent) || null
const digestOf = (node: Node) =>
  typeof node.internal.contentDigest === "string" && node.internal.contentDigest
    ? node.internal.contentDigest
    : null
/**
 * msgpackr options of node data: structured clone keeps what v8.serialize keeps (Map, Set, Date,
 * cycles, …); decoded Buffers are copies, not views of the shared memory (a plugin writing into one
 * would change the stored node for every thread)
 */
const NODE_CODEC = { structuredClone: true, maxSharedStructures: 8160, copyBuffers: true } as const
/** the index file: plain msgpack */
const indexCodec = () => new Packr({ useRecords: false, moreTypes: true })

export class SharedMemoryDataStore {
  readonly name = "shared-memory"
  /** query workers attach to the main thread's memory instead of loading a copy of all nodes */
  readonly sharedAcrossThreads = true
  /** nodes are decoded on demand: object identity is not stable, mutated nodes have to be set again */
  readonly lazy = true

  private readonly dir: string
  private readonly readonly: boolean
  private readonly envKey: string
  private arena = new Arena()
  private readonly cache: NodeCache<Node>
  /** id → record address (PENDING: not written yet), in insertion order */
  private readonly addresses = new Map<string, number>()
  /** type → ids in insertion order */
  private readonly byType = new Map<string, Set<string>>()
  private types: string[] = []
  private readonly typeIndexes = new Map<string, number>()
  /** node writes not encoded yet (the arena has the previous version, if any) */
  private readonly pending = new Map<string, Node>()
  private structures: Structure[] = []
  private codec: Packr
  private maxCounter = 0
  /** bytes of records that were superseded or deleted */
  private garbage = 0
  /** the data file of the last persist and the bytes of each segment it holds */
  private dataId: string | undefined
  private persistedLengths: number[] = []
  /** changed since the last persist() / load() */
  private dirty = true

  constructor(options: SharedMemoryDataStoreOptions & { cacheDir?: string } = {}) {
    this.dir = path.resolve(
      options.dir ?? path.join(options.cacheDir ?? ".cache", "data", "shared-memory"),
    )
    this.readonly = !isMainThread
    this.envKey = `little-gatsby-datastore-shared-memory:${this.dir}`
    // (query workers read most nodes once per page: a small cache is enough there)
    this.cache = new NodeCache(Math.max(1, options.cacheSize ?? (this.readonly ? 2_000 : 10_000)))
    this.codec = this.createCodec([])
  }

  private createCodec(structures: Structure[]) {
    this.structures = structures
    return new Packr({
      ...NODE_CODEC,
      structures,
      getStructures: () => this.structures,
      saveStructures: (s: Structure[]) => {
        this.structures = s
        // (workers only decode with the structures of their snapshot)
        return !this.readonly
      },
    })
  }

  // ---- encoding ----------------------------------------------------------------------------------

  private decode(address: number): Node {
    const { buffer, start, end } = this.arena.data(address)
    return this.codec.unpack(buffer, { start, end }) as Node
  }

  private typeIndex(type: string): number {
    let index = this.typeIndexes.get(type)
    if (index === undefined) {
      index = this.types.length
      this.types.push(type)
      this.typeIndexes.set(type, index)
    }
    return index
  }

  private idsOf(type: string): Set<string> {
    let ids = this.byType.get(type)
    if (!ids) {
      ids = new Set()
      this.byType.set(type, ids)
    }
    return ids
  }

  /** encodes buffered writes into the arena */
  private flush() {
    if (!this.pending.size) return
    for (const [id, node] of this.pending) {
      let data: Uint8Array
      try {
        data = this.codec.pack(node)
      } catch (e) {
        throw new Error(
          `The shared-memory datastore could not serialize node "${id}" (${node.internal.type}): ${(e as Error).message}`,
          { cause: e },
        )
      }
      const previous = this.addresses.get(id)
      if (previous !== undefined && previous !== PENDING) this.garbage += this.arena.size(previous)
      // (an existing key keeps its position: insertion order is not changed by updates)
      this.addresses.set(
        id,
        this.arena.write(
          id,
          this.typeIndex(node.internal.type),
          parentOf(node),
          digestOf(node),
          data,
        ),
      )
      this.pending.delete(id)
      // later reads get what was written, like a query worker would (mutating a node without
      // setting it again does not change the stored node)
      this.cache.delete(id)
    }
    if (this.garbage > COMPACT_MIN_BYTES && this.garbage > this.arena.bytes * COMPACT_SHARE_WRITE)
      this.compact()
  }

  /** copies the live records into new segments (the old ones are freed once no thread uses them) */
  private compact() {
    const next = new Arena()
    for (const [id, address] of this.addresses)
      if (address !== PENDING) this.addresses.set(id, next.copy(this.arena, address))
    this.arena = next
    this.garbage = 0
    // the persisted data file has the old layout: the next persist writes a new one
    this.dataId = undefined
    // workers started from now on need the new snapshot (persist publishes it)
    if (!this.readonly) setEnvironmentData(this.envKey, undefined as unknown as string)
  }

  // ---- DataStore ---------------------------------------------------------------------------------

  getNode(id: string): Node | undefined {
    if (id == null) return undefined
    const pending = this.pending.get(id)
    if (pending) return pending
    const cached = this.cache.get(id)
    if (cached) return cached
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    const node = this.decode(address)
    this.cache.set(id, node)
    return node
  }

  /** batched lookup (keeps the order of `ids`, undefined for missing nodes) */
  getNodesByIds(
    ids: readonly string[],
    options: { cache?: boolean } = {},
  ): Array<Node | undefined> {
    if (options.cache !== false) return ids.map((id) => this.getNode(id))
    // without filling the cache (e.g. a lazy node list a plugin keeps)
    return ids.map((id) => {
      const pending = this.pending.get(id)
      if (pending) return pending
      const cached = this.cache.peek(id)
      if (cached) return cached
      const address = this.addresses.get(id)
      return address === undefined || address === PENDING ? undefined : this.decode(address)
    })
  }

  getTypes(): string[] {
    return [...this.byType].filter(([, ids]) => ids.size > 0).map(([type]) => type)
  }

  countNodes(typeName?: string): number {
    if (!typeName) return this.addresses.size
    return this.byType.get(typeName)?.size ?? 0
  }

  /** type of a node without decoding it */
  getNodeType(id: string): string | undefined {
    const pending = this.pending.get(id)
    if (pending) return pending.internal.type
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    return this.types[this.arena.typeIndex(address)]
  }

  /** parent id of a node without decoding it */
  getNodeParent(id: string): string | null | undefined {
    const pending = this.pending.get(id)
    if (pending) return parentOf(pending)
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    return this.arena.parent(address)
  }

  /** `internal.contentDigest` of a node without decoding it */
  getNodeDigest(id: string): string | undefined {
    const pending = this.pending.get(id)
    if (pending) return digestOf(pending) ?? undefined
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    return this.arena.digest(address)
  }

  /** highest `internal.counter` of all nodes, without decoding nodes */
  getMaxNodeCounter(): number {
    return this.maxCounter
  }

  /** node ids of a type in insertion order, without decoding nodes */
  getNodeIdsByType(typeName: string): string[] {
    return [...(this.byType.get(typeName) ?? [])]
  }

  /**
   * Nodes (all or of one type) in insertion order. Cached nodes are returned as they are; scanned
   * nodes are not put into the cache, so one scan over 200k nodes does not evict the recently used
   * ones.
   */
  private *scan(typeName?: string): Generator<Node> {
    this.flush()
    const ids = typeName === undefined ? this.addresses.keys() : this.byType.get(typeName)
    if (!ids) return
    for (const id of ids) {
      // (resolved at every step: nodes may change while a scan waits, e.g. for async resolvers)
      const pending = this.pending.get(id)
      if (pending) {
        yield pending
        continue
      }
      const address = this.addresses.get(id)
      if (address === undefined || address === PENDING) continue
      yield this.cache.peek(id) ?? this.decode(address)
    }
  }

  getNodes(): Node[] {
    return [...this.scan()]
  }
  getNodesByType(typeName: string): Node[] {
    return [...this.scan(typeName)]
  }
  iterateNodes(): Iterable<Node> {
    return this.scan()
  }
  iterateNodesByType(typeName: string): Iterable<Node> {
    return this.scan(typeName)
  }

  setNode(node: Node, oldNode?: Node): void {
    if (this.readonly) throw new Error("The shared-memory datastore is read-only in worker threads")
    if (oldNode && oldNode.id !== node.id) this.deleteNode(oldNode)
    const { id } = node
    const type = node.internal.type
    const previousType = this.getNodeType(id)
    // a new type: written as a new node (the end of the insertion order, like after a delete)
    if (previousType !== undefined && previousType !== type) this.deleteNode(node)
    if (!this.addresses.has(id)) this.addresses.set(id, PENDING)
    this.idsOf(type).add(id)
    const counter = node.internal.counter
    if (typeof counter === "number" && counter > this.maxCounter) this.maxCounter = counter
    this.pending.set(id, node)
    this.dirty = true
    if (this.pending.size >= FLUSH_EVERY) this.flush()
  }

  deleteNode(node: Node): void {
    if (this.readonly) throw new Error("The shared-memory datastore is read-only in worker threads")
    const { id } = node
    const address = this.addresses.get(id)
    if (address === undefined) return
    const type = this.getNodeType(id)
    if (type !== undefined) this.byType.get(type)?.delete(id)
    if (address !== PENDING) this.garbage += this.arena.size(address)
    this.addresses.delete(id)
    this.pending.delete(id)
    this.cache.delete(id)
    this.dirty = true
  }

  async ready(): Promise<void> {
    this.flush()
  }

  clear(): void {
    this.pending.clear()
    this.cache.clear()
    this.addresses.clear()
    this.byType.clear()
    this.types = []
    this.typeIndexes.clear()
    this.codec = this.createCodec([])
    this.arena = new Arena()
    this.garbage = 0
    this.maxCounter = 0
    this.dataId = undefined
    this.persistedLengths = []
    this.dirty = true
  }

  /**
   * Restores the nodes of the last persist(). Worker threads attach to the main thread's memory
   * (or read the persisted files when they were not started by it). Returns true when nodes were
   * restored.
   */
  async load(): Promise<boolean> {
    this.clear()
    if (this.readonly) {
      const shared = getEnvironmentData(this.envKey) as Snapshot | undefined
      if (shared?.version === FORMAT_VERSION) {
        this.restore(new Arena(shared.segments, shared.lengths), shared)
        return this.addresses.size > 0
      }
    }
    const index = this.readIndex()
    if (!index) return false
    const arena = this.readData(index)
    if (!arena) return false
    this.restore(arena, index)
    if (!this.readonly) {
      this.dataId = index.dataId
      this.persistedLengths = index.lengths.slice()
      this.dirty = false
    }
    return this.addresses.size > 0
  }

  private restore(arena: Arena, snapshot: Omit<Snapshot, "segments">) {
    this.arena = arena
    this.types = snapshot.types.slice()
    this.types.forEach((type, i) => this.typeIndexes.set(type, i))
    this.codec = this.createCodec(snapshot.structures.slice())
    this.maxCounter = snapshot.maxCounter
    let live = 0
    for (const address of snapshot.addresses) {
      const id = arena.id(address)
      this.addresses.set(id, address)
      this.idsOf(this.types[arena.typeIndex(address)]!).add(id)
      // (only writers compact)
      if (!this.readonly) live += arena.size(address)
    }
    this.garbage = this.readonly ? 0 : arena.bytes - live
  }

  private readIndex(): IndexFile | undefined {
    let raw: Buffer
    try {
      raw = fs.readFileSync(path.join(this.dir, "index"))
    } catch {
      return undefined
    }
    try {
      if (raw.toString("latin1", 0, MAGIC.length) !== MAGIC) return undefined
      const index = indexCodec().unpack(raw.subarray(MAGIC.length)) as IndexFile
      return index?.version === FORMAT_VERSION ? index : undefined
    } catch {
      return undefined
    }
  }

  /** reads the persisted segments into new shared memory */
  private readData(index: IndexFile): Arena | undefined {
    let fd: number
    try {
      fd = fs.openSync(path.join(this.dir, `data-${index.dataId}`), "r")
    } catch {
      return undefined
    }
    try {
      const total = index.lengths.reduce((a, b) => a + b, 0)
      if (fs.fstatSync(fd).size < total) return undefined
      const arena = new Arena()
      let position = 0
      for (const length of index.lengths) {
        const segment = arena.addSegment(length)
        const buffer = arena.buffer(segment)
        for (let read = 0; read < length;) {
          const n = fs.readSync(fd, buffer, read, length - read, position + read)
          if (n <= 0) return undefined
          read += n
        }
        arena.lengths[segment] = length
        arena.bytes += length
        position += length
      }
      return arena
    } finally {
      fs.closeSync(fd)
    }
  }

  /**
   * Writes the nodes to disk (only the bytes added since the last persist, unless the arena was
   * compacted) and publishes the memory for query workers started from now on.
   */
  async persist(): Promise<void> {
    if (this.readonly) return
    this.flush()
    if (this.garbage > COMPACT_MIN_BYTES && this.garbage > this.arena.bytes * COMPACT_SHARE_PERSIST)
      this.compact()
    const snapshot: Snapshot = {
      version: FORMAT_VERSION,
      segments: this.arena.segments.slice(),
      lengths: this.arena.lengths.slice(),
      addresses: Float64Array.from(this.addresses.values()),
      types: this.types.slice(),
      // (msgpackr adds properties to its structure arrays: plain arrays of keys can be cloned)
      structures: this.structures.map((s) => (Array.isArray(s) ? [...s] : s)),
      maxCounter: this.maxCounter,
    }
    if (this.dirty || !this.dataId) await this.write(snapshot)
    setEnvironmentData(this.envKey, snapshot as unknown as string)
  }

  private async write(snapshot: Snapshot) {
    await fs.promises.mkdir(this.dir, { recursive: true })
    const { lengths } = snapshot
    const total = lengths.reduce((a, b) => a + b, 0)
    // appending needs the data file of the last persist, complete
    let dataId = this.dataId
    if (dataId) {
      const persisted = this.persistedLengths.reduce((a, b) => a + b, 0)
      const size = await fs.promises.stat(path.join(this.dir, `data-${dataId}`)).then(
        (s) => s.size,
        () => -1,
      )
      if (size < persisted) dataId = undefined
    }
    // a new data file (nothing persisted yet, or compacted): previous files are never overwritten,
    // so a crash before the index is written leaves the last persisted state intact
    const fresh = !dataId
    if (fresh) dataId = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`
    const handle = await fs.promises.open(path.join(this.dir, `data-${dataId}`), fresh ? "w" : "r+")
    try {
      let position = 0
      for (let i = 0; i < lengths.length; i++) {
        // only the bytes appended since the last persist (only the last segment ever grows)
        const from = fresh ? 0 : Math.min(this.persistedLengths[i] ?? 0, lengths[i]!)
        if (lengths[i]! > from)
          await writeFully(handle, this.arena.buffer(i), from, lengths[i]! - from, position + from)
        position += lengths[i]!
      }
      // (bytes of a run that wrote and did not persist)
      await handle.truncate(total)
    } finally {
      await handle.close()
    }
    const index: IndexFile = {
      version: FORMAT_VERSION,
      dataId: dataId!,
      lengths,
      addresses: snapshot.addresses,
      types: snapshot.types,
      structures: snapshot.structures,
      maxCounter: snapshot.maxCounter,
    }
    const indexFile = path.join(this.dir, "index")
    const tmp = `${indexFile}.${process.pid}.tmp`
    await fs.promises.writeFile(
      tmp,
      Buffer.concat([Buffer.from(MAGIC, "latin1"), indexCodec().pack(index)]),
    )
    await fs.promises.rename(tmp, indexFile)
    this.dataId = dataId
    this.persistedLengths = lengths.slice()
    this.dirty = false
    // data files of earlier layouts, temporary files of runs that did not finish
    for (const name of await fs.promises.readdir(this.dir))
      if (
        (name.startsWith("data-") && name !== `data-${dataId}`) ||
        (name.startsWith("index.") && name.endsWith(".tmp") && path.join(this.dir, name) !== tmp)
      )
        await fs.promises.rm(path.join(this.dir, name), { force: true })
  }

  /** flushes buffered writes (nothing is held open) */
  close(): void {
    if (!this.readonly) this.flush()
  }
}

async function writeFully(
  handle: fs.promises.FileHandle,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
) {
  while (length > 0) {
    const { bytesWritten } = await handle.write(buffer, offset, length, position)
    offset += bytesWritten
    position += bytesWritten
    length -= bytesWritten
  }
}

/**
 * The datastore factory for gatsby-config:
 *
 * ```ts
 * import { sharedMemoryDataStore } from "little-gatsby-datastore-shared-memory"
 * export default { datastore: sharedMemoryDataStore() }
 * ```
 */
export function sharedMemoryDataStore(options: SharedMemoryDataStoreOptions = {}) {
  return ({ cacheDir }: { cacheDir: string }) => new SharedMemoryDataStore({ ...options, cacheDir })
}

export default sharedMemoryDataStore
