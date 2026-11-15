import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"

/**
 * Gatsby compatible plugin cache (`cache.get/set/del`, `cache.directory`).
 * Values live in memory and are persisted to `.cache/caches/<name>/` with v8 serialization.
 */
export class GatsbyCache {
  readonly name: string
  readonly directory: string
  private data: Map<string, unknown> | null = null
  private dirty = false
  private readonly file: string

  constructor(name: string, rootDir: string) {
    this.name = name
    this.directory = path.join(rootDir, "caches", name.replace(/[/\\]/g, "-"))
    this.file = path.join(this.directory, "__cache.v8")
  }

  init() {
    fs.mkdirSync(this.directory, { recursive: true })
    return this
  }

  private load(): Map<string, unknown> {
    if (this.data) return this.data
    try {
      this.data = v8.deserialize(fs.readFileSync(this.file)) as Map<string, unknown>
    } catch {
      this.data = new Map()
    }
    return this.data
  }

  async get<T = any>(key: string): Promise<T | undefined> {
    return this.load().get(key) as T | undefined
  }

  async set<T>(key: string, value: T): Promise<T> {
    this.load().set(key, value)
    this.dirty = true
    return value
  }

  async del(key: string): Promise<void> {
    if (this.load().delete(key)) this.dirty = true
  }

  async reset(): Promise<void> {
    this.data = new Map()
    this.dirty = true
  }

  persist() {
    if (!this.dirty || !this.data) return
    try {
      fs.mkdirSync(this.directory, { recursive: true })
      fs.writeFileSync(this.file, v8.serialize(this.data))
      this.dirty = false
    } catch (e) {
      // values that cannot be serialized (functions...) are kept in memory only
      if (process.env.LITTLE_GATSBY_VERBOSE) console.warn(`Could not persist cache "${this.name}":`, e)
    }
  }
}

const caches = new Map<string, GatsbyCache>()
let cacheRoot = path.join(process.cwd(), ".cache")

export function setCacheRoot(dir: string) {
  cacheRoot = dir
  caches.clear()
}

export function getCache(name: string): GatsbyCache {
  let cache = caches.get(name)
  if (!cache) {
    cache = new GatsbyCache(name, cacheRoot).init()
    caches.set(name, cache)
  }
  return cache
}

export function persistCaches() {
  for (const cache of caches.values()) cache.persist()
}
