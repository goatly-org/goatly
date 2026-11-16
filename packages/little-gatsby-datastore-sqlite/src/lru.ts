/** Least recently used cache with a maximum number of entries (Map keeps insertion order). */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>()

  constructor(private readonly max: number) {}

  get size() {
    return this.map.size
  }

  get(key: K): V | undefined {
    const value = this.map.get(key)
    if (value === undefined) return undefined
    // move to the end (most recently used)
    this.map.delete(key)
    this.map.set(key, value)
    return value
  }

  peek(key: K): V | undefined {
    return this.map.get(key)
  }

  set(key: K, value: V) {
    this.map.delete(key)
    this.map.set(key, value)
    if (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as K
      this.map.delete(oldest)
    }
  }

  delete(key: K) {
    this.map.delete(key)
  }

  clear() {
    this.map.clear()
  }
}
