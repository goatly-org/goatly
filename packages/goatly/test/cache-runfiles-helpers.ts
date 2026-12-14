// What a layer diff or a file-level sync sees of the plugin cache's files: shared by
// cache-runfiles.test.ts (the modules) and cache-runfiles.e2e.test.ts (the builds of a site).
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

/** what a layer diff or a file-level sync sees of each file: inode, size, times and content */
export function snapshot(dir: string) {
  return new Map(
    fs.readdirSync(dir).map((f) => {
      const stat = fs.statSync(path.join(dir, f))
      const hash = crypto
        .createHash("sha1")
        .update(fs.readFileSync(path.join(dir, f)))
        .digest("hex")
      return [f, `${stat.ino} ${stat.size} ${stat.mtimeMs} ${stat.ctimeMs} ${hash}`]
    }),
  )
}

export function diff(before: Map<string, string>, after: Map<string, string>) {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort()
  return {
    created: names.filter((f) => !before.has(f)),
    modified: names.filter((f) => before.has(f) && after.has(f) && before.get(f) !== after.get(f)),
    deleted: names.filter((f) => !after.has(f)),
  }
}
