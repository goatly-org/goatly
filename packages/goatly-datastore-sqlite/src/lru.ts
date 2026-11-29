/**
 * Least recently used cache with a maximum number of entries (Map keeps insertion order) and –
 * with `maxBytes` – about that many bytes (the sizes given with the entries, e.g. the encoded size
 * of a node: a few thousand large nodes can take gigabytes once decoded).
 */
export class LruCache<K, V> {
  private readonly map = new Map<K, { value: V; bytes: number }>()
  private totalBytes = 0

  constructor(
    private readonly max: number,
    private readonly maxBytes = Infinity,
  ) {}

  get size() {
    return this.map.size
  }

  get bytes() {
    return this.totalBytes
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (entry === undefined) return undefined
    // move to the end (most recently used)
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  peek(key: K): V | undefined {
    return this.map.get(key)?.value
  }

  /** `bytes`: the entry's size (e.g. its encoded size) for `maxBytes` */
  set(key: K, value: V, bytes = 0) {
    this.delete(key)
    // (one entry larger than half the cache would only push out the others)
    if (bytes > this.maxBytes / 2) return
    this.map.set(key, { value, bytes })
    this.totalBytes += bytes
    while (this.map.size > this.max || this.totalBytes > this.maxBytes) {
      const oldest = this.map.keys().next().value as K
      this.delete(oldest)
    }
  }

  delete(key: K) {
    const entry = this.map.get(key)
    if (entry === undefined) return
    this.map.delete(key)
    this.totalBytes -= entry.bytes
  }

  clear() {
    this.map.clear()
    this.totalBytes = 0
  }
}
