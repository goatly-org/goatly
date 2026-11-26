/**
 * Approximate LRU cache with two generations: entries go into `young`; when it is full it becomes
 * `old` and the previous `old` generation is dropped. A hit in `old` moves the entry back to
 * `young`. At most `max` entries are kept.
 *
 * A Map based LRU (delete + set on every hit, evict with `keys().next()`) is several times slower
 * in V8: deleted entries stay in the Map's table as holes until it is rehashed, so evicting the
 * oldest entry has to skip over a growing run of them.
 */
export class NodeCache<V> {
  private young = new Map<string, V>()
  private old = new Map<string, V>()
  private readonly half: number
  /** the most entries kept */
  readonly max: number

  constructor(max: number) {
    this.max = max
    this.half = Math.max(1, Math.ceil(max / 2))
  }

  get size() {
    return this.young.size + this.old.size
  }

  get(key: string): V | undefined {
    const value = this.young.get(key)
    if (value !== undefined) return value
    const old = this.old.get(key)
    if (old === undefined) return undefined
    this.old.delete(key)
    this.add(key, old)
    return old
  }

  /** without counting as a use */
  peek(key: string): V | undefined {
    return this.young.get(key) ?? this.old.get(key)
  }

  set(key: string, value: V) {
    this.old.delete(key)
    this.add(key, value)
  }

  delete(key: string) {
    this.young.delete(key)
    this.old.delete(key)
  }

  clear() {
    this.young = new Map()
    this.old = new Map()
  }

  private add(key: string, value: V) {
    this.young.set(key, value)
    if (this.young.size >= this.half) {
      this.old = this.young
      this.young = new Map()
    }
  }
}
