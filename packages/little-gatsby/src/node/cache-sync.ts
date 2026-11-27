import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { reporter } from "./reporter"

/**
 * `.cache` after an OS crash or a power loss. Most of it is not fsynced while a run writes (the
 * plugin cache runs with synchronous = OFF; the node store, the build state and the files of
 * plugins are written without fsync): a process that crashes or is killed loses nothing, the OS
 * still has its writes. When the system goes down before they reach the disk, any of them can come
 * back torn without an error on reading (an SQLite index page older than its table's, older bytes
 * in a node store record, a build state that lists a page as current whose file came back empty).
 * So a run marks `.cache` as unsynced before its first write (`markUnsynced`, with the boot of the
 * system), and a successful build or develop's close() with a settled state syncs the files it
 * changed and then removes the marker (`syncCache`). A start that finds a marker of another boot
 * deletes `.cache`; one of this boot (a failed, killed or crashed run) keeps it. So a reboot right
 * after a failed build costs one cold build too.
 *
 * Not covered: public/, which is not synced (a power loss shortly after a build can leave torn
 * files there for the next builds, until `gatsby clean`; after the deletion every page and its
 * page-data.json are written again, but not the files plugins copy there only when they are
 * missing); files outside `.cache` (a datastore's custom directory); a process that still writes to
 * `.cache` when another one ends its run (e.g. develop, when a build ends); a clock set back by
 * more than 2 s during a run (the changed files are found by their times); boot times less than 2
 * minutes apart where there is no boot id (not Linux); a VM resumed from a snapshot of a running
 * system.
 */

/** in `.cache`: `{ boot, time }`, from the start of a run until what it wrote is on disk */
export const UNSYNCED_MARKER = "little-gatsby-cache.unsynced"

/**
 * The boot of the system: Linux's boot id, elsewhere the time it booted (ms, from the clock and the
 * uptime: it moves with adjustments of the clock, see sameBoot)
 */
function currentBoot(): string | number {
  try {
    const id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
    if (id) return id
  } catch {}
  return Math.round(Date.now() - os.uptime() * 1000)
}

/** boot times at most this far apart are the same boot (a wrong "another boot": one cold build) */
const BOOT_TIME_TOLERANCE = 2 * 60_000

/** whether a marker's `boot` is the current one */
export function sameBoot(boot: unknown, current = currentBoot()): boolean {
  if (typeof boot === "number" && typeof current === "number")
    return Math.abs(boot - current) <= BOOT_TIME_TOLERANCE
  return boot === current
}

/** how far file times can be behind the clock (FAT's 2 s resolution, Linux's coarse clock) */
const TIME_SLACK = 2000

/**
 * Marks `cacheDir` as unsynced for this run (main thread, before the run writes to it): writes the
 * marker through to the disk. A marker that an earlier run left there and that is of another boot,
 * or can't be read, means that the system went down before that run's writes reached the disk:
 * `deleteCache` is called first, and true returned. One of this boot keeps its time: that run's
 * writes are synced with this one's. (Without a marker when it can't be written, e.g. to a
 * read-only disk. One left half written, e.g. on a full disk, counts as another boot's.)
 */
export function markUnsynced(cacheDir: string, deleteCache: () => void): boolean {
  const file = path.join(cacheDir, UNSYNCED_MARKER)
  let time = Date.now()
  let interrupted = false
  try {
    const marker = JSON.parse(fs.readFileSync(file, "utf8"))
    if (sameBoot(marker?.boot)) time = Math.min(time, marker.time)
    else interrupted = true
  } catch (e) {
    interrupted = (e as NodeJS.ErrnoException)?.code !== "ENOENT"
  }
  // (before that marker is replaced: a start that ends before the deletion leaves it for the next)
  if (interrupted) deleteCache()
  try {
    fs.writeFileSync(file, JSON.stringify({ boot: currentBoot(), time }))
    sync(file)
    sync(cacheDir, true)
  } catch {}
  return interrupted
}

/**
 * Ends the run (main thread, after a successful build or develop's close(), once nothing writes to
 * `cacheDir` and its databases are closed: a connection closed later would checkpoint its WAL into
 * the database file): fsyncs the files and directories in it that changed since the marker's time,
 * then removes the marker. It stays when one can't be synced.
 */
export function syncCache(cacheDir: string) {
  const file = path.join(cacheDir, UNSYNCED_MARKER)
  try {
    const { time } = JSON.parse(fs.readFileSync(file, "utf8"))
    syncChanged(cacheDir, time - TIME_SLACK)
    fs.rmSync(file)
    sync(cacheDir, true)
  } catch (e) {
    reporter.verbose(`.cache was not synced to disk: ${(e as Error)?.message ?? e}`)
  }
}

function syncChanged(dir: string, since: number) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) syncChanged(full, since)
    else if (entry.isFile() && changedSince(full, since)) sync(full)
  }
  // (its entries: files created, renamed or deleted in it)
  if (changedSince(dir, since)) sync(dir, true)
}

/** (the ctime too: a file written with an older mtime, e.g. from an archive, has a new ctime) */
function changedSince(file: string, since: number) {
  const { mtimeMs, ctimeMs } = fs.statSync(file)
  return Math.max(mtimeMs, ctimeMs) >= since
}

/** errors of a file system or platform that doesn't sync directories (e.g. VirtualBox's shares) */
const NO_DIRECTORY_SYNC = new Set(["EINVAL", "EISDIR", "ENOTSUP", "EPERM"])

/** fsync (F_FULLFSYNC on macOS with Node). Windows: files opened for writing, and no directories */
function sync(file: string, directory = false) {
  if (directory && process.platform === "win32") return
  const fd = fs.openSync(file, process.platform === "win32" ? "r+" : "r")
  try {
    fs.fsyncSync(fd)
  } catch (e) {
    if (!directory || !NO_DIRECTORY_SYNC.has((e as NodeJS.ErrnoException)?.code ?? "")) throw e
  } finally {
    fs.closeSync(fd)
  }
}
