import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

/**
 * A cache of JSON values, one file per key: for the bundler's process (StaticImage), instead of
 * the plugin cache. Its writes to the plugin cache's run file while query workers write to it
 * wait for the lock up to the busy timeout (a minute each). Best effort: a value that can't be
 * read or written is a miss.
 */
export class FileCache {
  constructor(private readonly dir: string) {}

  private file(key: string): string {
    return path.join(this.dir, `${createHash(`md5`).update(key).digest(`hex`)}.json`)
  }

  async get(key: string): Promise<any> {
    try {
      const entry = JSON.parse(await fs.promises.readFile(this.file(key), `utf8`))
      return entry?.key === key ? entry.value : undefined
    } catch {
      return undefined
    }
  }

  async set(key: string, value: unknown): Promise<unknown> {
    const file = this.file(key)
    // (renamed into place: a reader never sees a part of it)
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await fs.promises.mkdir(this.dir, { recursive: true })
      await fs.promises.writeFile(tmp, JSON.stringify({ key, value }))
      await fs.promises.rename(tmp, file)
    } catch {
      // (e.g. Windows: another process has the file open; it holds the same value)
      await fs.promises.rm(tmp, { force: true }).catch(() => {})
    }
    return value
  }
}
