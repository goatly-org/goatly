/**
 * Approximate LRU with two generations: entries go into `young`; when it is full it becomes `old`
 * and the previous `old` generation is dropped. A hit in `old` moves the entry back to `young`.
 *
 * A Map based LRU (delete + set on every hit, evict with `keys().next()`) is several times slower
 * in V8: deleted entries stay in the Map's table as holes until it is rehashed, so evicting the
 * oldest entry has to skip over a growing run of them.
 */
class Generations<V> {
  private young = new Map<string, Entry<V>>()
  private old = new Map<string, Entry<V>>()
  private youngBytes = 0
  private oldBytes = 0

  constructor(
    /** entries of a generation */
    private readonly half: number,
    /** bytes of a generation (Infinity: no limit) */
    readonly halfBytes: number,
  ) {}

  get size() {
    return this.young.size + this.old.size
  }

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

  peek(key: string): V | undefined {
    return (this.young.get(key) ?? this.old.get(key))?.value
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

  add(key: string, entry: Entry<V>) {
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

/** the keys read lately, in two generations like the entries (no values: see NodeCache) */
class Seen {
  private young = new Set<string>()
  private old = new Set<string>()

  constructor(private readonly half: number) {}

  /** whether `key` was seen lately; it is now */
  again(key: string): boolean {
    if (this.young.has(key)) return true
    const again = this.old.has(key)
    this.young.add(key)
    if (this.young.size >= this.half) {
      this.old = this.young
      this.young = new Set()
    }
    return again
  }
}

/** entries that were set once (see `secondRead`): these many, and at most these bytes */
const RECENT = 32
const RECENT_BYTES = 4 * 1024 * 1024
/** keys remembered as set once, for each entry the cache may keep */
const SEEN_PER_ENTRY = 8

/**
 * Approximate LRU cache with two generations (see Generations). At most `max` entries are kept and
 * – with `maxBytes` – about that many bytes (the sizes given with the entries, e.g. the encoded
 * size of a node: a few thousand nodes of a CMS can take gigabytes once decoded).
 *
 * `secondRead`: an entry is kept only when its key is set a second time. A build reads most nodes
 * once – the node of the page a query runs for, the entries a list page shows – and some again and
 * again: the author, the category, the site's settings. Kept for the next thousand reads, a node
 * read once is garbage that lived long enough to be moved to V8's old generation, where a full
 * collection has to find it: for a site of large nodes that was a node's size (twice, for text
 * beyond Latin-1) of old-generation garbage per page. So a key that is set for the first time is
 * only remembered (`SEEN_PER_ENTRY` keys per entry of the cache), and its value stays for the next
 * `RECENT` values – reads that follow each other, like a query's, get the same object, and it dies
 * young. Set again while the key is remembered – the node was decoded a second time – it is kept
 * like any entry. (For readers only: where nodes are written, an action looks for the object a
 * plugin read in the cache, see the logfile store's constructor.)
 */
export class NodeCache<V> {
  private readonly main: Generations<V>
  /** the values set once, a few of them (`secondRead`) */
  private readonly recent: Generations<V> | undefined
  private readonly seen: Seen | undefined
  /** the most entries kept (with `secondRead`: and up to RECENT values set once) */
  readonly max: number
  /** about the most bytes kept (Infinity: no limit) */
  readonly maxBytes: number

  constructor(max: number, maxBytes = Infinity, options: { secondRead?: boolean } = {}) {
    this.max = max
    this.maxBytes = maxBytes
    this.main = new Generations(Math.max(1, Math.ceil(max / 2)), maxBytes / 2)
    if (options.secondRead) {
      // (at most the cache's own size: a cache of a few entries or bytes stays that small)
      this.recent = new Generations(
        Math.max(1, Math.min(RECENT, max) / 2),
        Math.min(RECENT_BYTES, maxBytes) / 2,
      )
      this.seen = new Seen(Math.max(RECENT, SEEN_PER_ENTRY * max) / 2)
    }
  }

  get size() {
    return this.main.size + (this.recent?.size ?? 0)
  }

  /** the bytes of the entries kept (their sizes as given) */
  get bytes() {
    return this.main.bytes + (this.recent?.bytes ?? 0)
  }

  get(key: string): V | undefined {
    return this.main.get(key) ?? this.recent?.peek(key)
  }

  /** without counting as a use */
  peek(key: string): V | undefined {
    return this.main.peek(key) ?? this.recent?.peek(key)
  }

  /** `bytes`: the entry's size (e.g. its encoded size) for `maxBytes` */
  set(key: string, value: V, bytes = 0) {
    this.delete(key)
    // (one entry larger than a generation would only push out all others)
    if (bytes > this.main.halfBytes) return
    if (this.recent && !this.seen!.again(key)) {
      if (bytes <= this.recent.halfBytes) this.recent.add(key, { value, bytes })
      return
    }
    this.main.add(key, { value, bytes })
  }

  delete(key: string) {
    this.main.delete(key)
    this.recent?.delete(key)
  }

  /** (the keys set once stay remembered: what is read again afterwards is kept at once) */
  clear() {
    this.main.clear()
    this.recent?.clear()
  }
}

interface Entry<V> {
  value: V
  bytes: number
}
