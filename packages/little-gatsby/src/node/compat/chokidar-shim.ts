import { EventEmitter } from "node:events"
import fs from "node:fs"
import path from "node:path"
import picomatch from "picomatch"

/**
 * `chokidar` for `little-gatsby build`: plugins like gatsby-source-filesystem start a persistent
 * file watcher even in builds. With 100k+ files that exceeds the inotify watch limit
 * (`ENOSPC: System limit for number of file watchers reached`) and costs memory and time. A build
 * never needs change events, so this replacement only walks the paths once and emits the events of
 * chokidar's initial scan (`add`, `addDir`, `ready`) – same options for `ignored`, `ignoreInitial`,
 * `cwd`, `depth`, `followSymlinks` and `alwaysStat` as chokidar 3.
 */

type Matcher = string | RegExp | ((path: string, stats?: fs.Stats) => boolean)

export interface WatchOptions {
  ignored?: Matcher | Matcher[]
  ignoreInitial?: boolean
  cwd?: string
  depth?: number
  followSymlinks?: boolean
  alwaysStat?: boolean
  persistent?: boolean
  [option: string]: unknown
}

const unix = (p: string) => p.replace(/\\/g, "/")

function createIgnoreMatcher(
  ignored: WatchOptions["ignored"],
  cwd = "",
): (p: string, stats?: fs.Stats) => boolean {
  const list = ignored === undefined ? [] : Array.isArray(ignored) ? ignored : [ignored]
  const positive: Array<(p: string, stats?: fs.Stats) => boolean> = []
  const negative: Array<(p: string) => boolean> = []
  const add = (pattern: string, target: Array<(p: string) => boolean>) => {
    const glob = picomatch(pattern, { dot: true })
    target.push((p) => p === pattern || glob(p))
  }
  for (const matcher of list) {
    if (typeof matcher === "function") positive.push(matcher)
    else if (matcher instanceof RegExp) positive.push((p) => matcher.test(p))
    else if (typeof matcher === "string") {
      const negated = matcher.startsWith("!")
      const raw = negated ? matcher.slice(1) : matcher
      const pattern = unix(path.isAbsolute(raw) ? raw : path.join(cwd, raw))
      if (negated) {
        add(pattern, negative)
        continue
      }
      add(pattern, positive as Array<(p: string) => boolean>)
      // plain paths also ignore everything below them (chokidar adds "/**")
      if (!picomatch.scan(pattern).isGlob)
        add(`${pattern}/**`, positive as Array<(p: string) => boolean>)
    }
  }
  return (p, stats) => {
    const normalized = unix(p)
    if (negative.some((m) => m(normalized))) return false
    return positive.some((m) => m(normalized, stats))
  }
}

export class FSWatcher extends EventEmitter {
  readonly options: WatchOptions
  private closed = false
  private scanning: Promise<void> = Promise.resolve()
  private readyEmitted = false
  private readonly watched = new Map<string, Set<string>>()
  private readonly isIgnored: (p: string, stats?: fs.Stats) => boolean

  constructor(options: WatchOptions = {}) {
    super()
    this.options = { followSymlinks: true, ...options }
    this.isIgnored = createIgnoreMatcher(options.ignored, options.cwd)
  }

  add(paths: string | readonly string[]): this {
    const list = typeof paths === "string" ? [paths] : [...paths]
    // listeners are attached right after watch(): start on the next tick, like chokidar
    this.scanning = this.scanning
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(async () => {
        for (const p of list) await this.scanRoot(p)
        if (!this.closed && !this.readyEmitted) {
          this.readyEmitted = true
          this.emit("ready")
        }
      })
      .catch((error) => {
        if (!this.closed) this.emit("error", error)
      })
    return this
  }

  unwatch(_paths?: string | readonly string[]): this {
    return this
  }

  async close(): Promise<void> {
    this.closed = true
    this.removeAllListeners()
  }

  getWatched(): Record<string, string[]> {
    return Object.fromEntries([...this.watched].map(([dir, names]) => [dir, [...names].sort()]))
  }

  private display(p: string) {
    return this.options.cwd ? path.relative(this.options.cwd, p) : p
  }

  private emitEvent(event: "add" | "addDir", p: string, stats?: fs.Stats) {
    if (this.closed || this.options.ignoreInitial) return
    const shown = this.display(p)
    if (this.options.alwaysStat && stats) {
      this.emit(event, shown, stats)
      this.emit("all", event, shown, stats)
    } else {
      this.emit(event, shown)
      this.emit("all", event, shown)
    }
  }

  private async scanRoot(input: string) {
    const target = path.normalize(
      this.options.cwd && !path.isAbsolute(input) ? path.join(this.options.cwd, input) : input,
    )
    let stats: fs.Stats
    try {
      stats = this.options.followSymlinks
        ? await fs.promises.stat(target)
        : await fs.promises.lstat(target)
    } catch (e) {
      // like chokidar: missing paths are no error
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return
      throw e
    }
    if (this.isIgnored(target, stats)) return
    const parent = path.dirname(target)
    if (!this.watched.has(parent)) this.watched.set(parent, new Set())
    this.watched.get(parent)!.add(path.basename(target))
    if (stats.isDirectory()) {
      this.emitEvent("addDir", target, stats)
      await this.scanDirectory(target, 0)
    } else this.emitEvent("add", target, stats)
  }

  private async scanDirectory(dir: string, depth: number) {
    if (this.closed) return
    if (this.options.depth !== undefined && depth > this.options.depth) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return
      throw e
    }
    const names = new Set<string>()
    this.watched.set(dir, names)
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      let stats: fs.Stats | undefined
      if (entry.isSymbolicLink()) {
        if (!this.options.followSymlinks) continue
        try {
          stats = await fs.promises.stat(full)
        } catch {
          continue // broken link
        }
        isDirectory = stats.isDirectory()
        isFile = stats.isFile()
      } else if (this.options.alwaysStat) stats = await fs.promises.stat(full)
      if (this.isIgnored(full, stats)) continue
      names.add(entry.name)
      if (isDirectory) {
        this.emitEvent("addDir", full, stats)
        await this.scanDirectory(full, depth + 1)
      } else if (isFile) this.emitEvent("add", full, stats)
    }
  }
}

export function watch(paths: string | readonly string[], options: WatchOptions = {}): FSWatcher {
  return new FSWatcher(options).add(paths)
}

export default { watch, FSWatcher }
