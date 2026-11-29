import fs from "node:fs"
import path from "node:path"
import { slash } from "../utils/paths"

export interface ManifestChunk {
  file: string
  src?: string
  name?: string
  isEntry?: boolean
  isDynamicEntry?: boolean
  imports?: string[]
  dynamicImports?: string[]
  css?: string[]
  assets?: string[]
}
export type Manifest = Record<string, ManifestChunk>

export interface PageAssets {
  scripts: string[]
  modulePreloads: string[]
  stylesheets: string[]
}

export function readManifest(publicDir: string): Manifest {
  const file = path.join(publicDir, ".vite", "manifest.json")
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Manifest
  return manifest
}

/**
 * The manifest without its keys (source paths, relative to the project root, so for modules
 * outside it, like little-gatsby's client entry, they depend on where the project is): its chunks
 * by output file (content-hashed), with what they import as output files too. What the build hash
 * is computed from, so that the same output gives the same hash wherever the site is built (on
 * Windows the paths across drives differ even more, e.g. a temp dir on C: and the package on D:).
 */
export function manifestFingerprint(manifest: Manifest): string {
  const file = (key: string) => manifest[key]?.file ?? key
  const chunks = Object.values(manifest).map((c) =>
    JSON.stringify({
      file: c.file,
      name: c.name,
      isEntry: c.isEntry,
      isDynamicEntry: c.isDynamicEntry,
      imports: c.imports?.map(file),
      dynamicImports: c.dynamicImports?.map(file),
      css: c.css,
      assets: c.assets,
    }),
  )
  // (sorted: the order of the keys is that of the source paths)
  return `[${chunks.sort().join(",")}]`
}

/** entries of AssetResolver's cache (MDX pages have a component path each: bounded) */
const CACHE_ENTRIES = 1000

/** Resolves script/modulepreload/stylesheet URLs for page component chunks from the Vite manifest. */
export class AssetResolver {
  private cache = new Map<string, PageAssets>()
  private entryKey: string
  constructor(
    private manifest: Manifest,
    private root: string,
    private base: string,
  ) {
    this.entryKey = Object.keys(manifest).find((k) => manifest[k]!.isEntry) ?? ""
    if (!this.entryKey) throw new Error("Client entry not found in the Vite manifest")
  }

  private url(file: string) {
    return `${this.base}${file}`
  }

  private collect(key: string, js: Set<string>, css: Set<string>, seen: Set<string>) {
    if (seen.has(key)) return
    seen.add(key)
    const chunk = this.manifest[key]
    if (!chunk) return
    js.add(chunk.file)
    for (const c of chunk.css ?? []) css.add(c)
    for (const k of chunk.imports ?? []) this.collect(k, js, css, seen)
  }

  private keyFor(componentPath: string): string | undefined {
    const rel = slash(path.relative(this.root, componentPath))
    if (this.manifest[rel]) return rel
    const base = rel.split("?")[0]!
    if (this.manifest[base]) return base
    return Object.keys(this.manifest).find(
      (k) => this.manifest[k]!.src === rel || this.manifest[k]!.src === base,
    )
  }

  forComponents(componentPaths: string[]): PageAssets {
    const cacheKey = componentPaths.join("|")
    const cached = this.cache.get(cacheKey)
    if (cached) return cached
    const entryJs = new Set<string>()
    const css = new Set<string>()
    const seen = new Set<string>()
    this.collect(this.entryKey, entryJs, css, seen)
    const pageJs = new Set<string>()
    for (const c of componentPaths) {
      const key = this.keyFor(c)
      if (key) this.collect(key, pageJs, css, seen)
    }
    const entryFile = this.manifest[this.entryKey]!.file
    const preloads = [...entryJs, ...pageJs].filter((f) => f !== entryFile)
    const assets: PageAssets = {
      scripts: [this.url(entryFile)],
      modulePreloads: preloads.map((f) => this.url(f)),
      stylesheets: [...css].map((f) => this.url(f)),
    }
    if (this.cache.size >= CACHE_ENTRIES) this.cache.clear()
    this.cache.set(cacheKey, assets)
    return assets
  }

  /**
   * Gatsby's chunk-map.json: the JS and CSS files each page component needs beyond the client entry,
   * by component chunk name. The client prefetches them (`<link rel=prefetch>`) for visible links,
   * without running page code.
   */
  chunkMap(components: Map<string, string>): Record<string, string[]> {
    const entryJs = new Set<string>()
    const entryCss = new Set<string>()
    const seen = new Set<string>()
    this.collect(this.entryKey, entryJs, entryCss, seen)
    const map: Record<string, string[]> = {}
    for (const [chunkName, componentPath] of components) {
      const key = this.keyFor(componentPath)
      if (!key) continue
      const js = new Set<string>()
      const css = new Set<string>()
      this.collect(key, js, css, new Set(seen))
      map[chunkName] = [...js, ...[...css].filter((c) => !entryCss.has(c))].map((f) => this.url(f))
    }
    return map
  }
}
