// The state files of a build as a layer diff sees them: shared by partitioned-state.test.ts (the
// modules) and partitioned-state.e2e.test.ts (the builds of a site).
import fs from "node:fs"
import path from "node:path"

/** what a layer diff sees of a file: replaced (inode), modified (mtime, ctime, size) or the same */
export type Snapshot = Map<string, string>
export function snapshot(root: string): Snapshot {
  const files: Snapshot = new Map()
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, entry.name)
      if (entry.isDirectory()) walk(file)
      else {
        const s = fs.statSync(file, { bigint: true })
        files.set(
          path.relative(root, file),
          `${s.ino}|${s.mtimeNs}|${s.ctimeNs}|${s.size}|${fs.readFileSync(file, "base64")}`,
        )
      }
    }
  }
  walk(root)
  return files
}
/** files of `after` that are new or differ from `before` */
export function changed(before: Snapshot, after: Snapshot): string[] {
  return [...after].filter(([f, s]) => before.get(f) !== s).map(([f]) => f)
}
export const removed = (before: Snapshot, after: Snapshot) =>
  [...before.keys()].filter((f) => !after.has(f))
// (mtime resolution: a rewrite within the same tick would look unchanged by mtime alone; the
// inode and ctime of a rename or write differ anyway)
export const tick = () => new Promise((resolve) => setTimeout(resolve, 15))
