import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Private temporary directories (archives are extracted into one): `<tmp>/lg-devtools-XXXXXX`
// with an `.owner` file ({ pid, startedAt }). They are removed on close and on exit; the ones of
// a killed process are swept at the next start (older than an hour, owner process gone).

export const TEMP_PREFIX = "lg-devtools-"
const OWNER = ".owner"
/** temp dirs of processes that are gone are removed when older than this */
export const STALE_AFTER = 60 * 60 * 1000

interface Owner {
  pid: number
  startedAt: number
}

/** a new private temp dir with an owner file */
export function makeTempDir(base = os.tmpdir()): string {
  const dir = fs.mkdtempSync(path.join(base, TEMP_PREFIX))
  const owner: Owner = { pid: process.pid, startedAt: Date.now() }
  fs.writeFileSync(path.join(dir, OWNER), JSON.stringify(owner), { flag: "wx", mode: 0o600 })
  return dir
}

function readOwner(dir: string): Owner | null {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(dir, OWNER), "utf8")) as Partial<Owner>
    return typeof owner.pid === "number" && typeof owner.startedAt === "number"
      ? { pid: owner.pid, startedAt: owner.startedAt }
      : null
  } catch {
    return null
  }
}

/** removes a temp dir made by makeTempDir (anything else is left alone); never throws */
export function removeTempDir(dir: string): boolean {
  if (!path.basename(dir).startsWith(TEMP_PREFIX) || !readOwner(dir)) return false
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    return true
  } catch {
    return false
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // (EPERM: it exists, as another user)
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Removes the temp dirs of processes that are gone (owner file, older than `maxAgeMs`, pid not
 * running); returns them. Directories without a valid owner file are never touched.
 */
export function sweepStale(
  options: { base?: string; maxAgeMs?: number; now?: number } = {},
): string[] {
  const base = options.base ?? os.tmpdir()
  const maxAgeMs = options.maxAgeMs ?? STALE_AFTER
  const now = options.now ?? Date.now()
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return []
  }
  const removed: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(TEMP_PREFIX)) continue
    const dir = path.join(base, entry.name)
    const owner = readOwner(dir)
    if (!owner || now - owner.startedAt < maxAgeMs) continue
    if (owner.pid === process.pid || alive(owner.pid)) continue
    if (removeTempDir(dir)) removed.push(dir)
  }
  return removed
}
