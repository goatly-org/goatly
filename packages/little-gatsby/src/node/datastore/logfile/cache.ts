/**
 * Approximate LRU cache with two generations: entries go into `young`; when it is full it becomes
 * `old` and the previous `old` generation is dropped. A hit in `old` moves the entry back to
 * `young`. At most `max` entries are kept and – with `maxBytes` – about that many bytes (the sizes
 * given with the entries, e.g. the encoded size of a node: a few thousand nodes of a CMS can take
 * gigabytes once decoded).
 *
 * A Map based LRU (delete + set on every hit, evict with `keys().next()`) is several times slower
 * in V8: deleted entries stay in the Map's table as holes until it is rehashed, so evicting the
 * oldest entry has to skip over a growing run of them.
 */
export class NodeCache<V> {
  private young = new Map<string, Entry<V>>()
  private old = new Map<string, Entry<V>>()
  private youngBytes = 0
  private oldBytes = 0
  private readonly half: number
  private readonly halfBytes: number
  /** the most entries kept */
  readonly max: number
  /** about the most bytes kept (Infinity: no limit) */
  readonly maxBytes: number

  constructor(max: number, maxBytes = Infinity) {
    this.max = max
    this.half = Math.max(1, Math.ceil(max / 2))
    this.maxBytes = maxBytes
    this.halfBytes = maxBytes / 2
  }

  get size() {
    return this.young.size + this.old.size
  }

  /** the bytes of the entries kept (their sizes as given) */
  get bytes() {
    return this.youngBytes + this.oldBytes
  }

  get(key: string): V | undefined {
    const entry = this.young.get(key)
    if (entry !== undefined) return entry.value
    const old = this.old.get(key)
    if (old === undefined) return undefined
    this.old.delete(key)
    this.oldBytes -= old.bytes
    this.add(key, old)
    return old.value
  }

  /** without counting as a use */
  peek(key: string): V | undefined {
    return (this.young.get(key) ?? this.old.get(key))?.value
  }

  /** `bytes`: the entry's size (e.g. its encoded size) for `maxBytes` */
  set(key: string, value: V, bytes = 0) {
    this.delete(key)
    // (one entry larger than a generation would only push out all others)
    if (bytes > this.halfBytes) return
    this.add(key, { value, bytes })
  }

  delete(key: string) {
    const young = this.young.get(key)
    if (young !== undefined) {
      this.young.delete(key)
      this.youngBytes -= young.bytes
    }
    const old = this.old.get(key)
    if (old !== undefined) {
      this.old.delete(key)
      this.oldBytes -= old.bytes
    }
  }

  clear() {
    this.young = new Map()
    this.old = new Map()
    this.youngBytes = 0
    this.oldBytes = 0
  }

  private add(key: string, entry: Entry<V>) {
    this.young.set(key, entry)
    this.youngBytes += entry.bytes
    if (this.young.size >= this.half || this.youngBytes >= this.halfBytes) {
      this.old = this.young
      this.oldBytes = this.youngBytes
      this.young = new Map()
      this.youngBytes = 0
    }
  }
}

interface Entry<V> {
  value: V
  bytes: number
}
