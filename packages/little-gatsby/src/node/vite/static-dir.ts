import fs from "node:fs"
import path from "node:path"
import type { Plugin } from "vite"

/** Per copy (by its path in `dest`): the inode and ctime of its source and of the copy. */
type Copies = Record<string, [number, number, number, number]>

/**
 * Copies `src` into `dest` like Vite's copyPublicDir (follows symlinks, keeps files that are no
 * longer in `src`), but skips a file whose copy was written by an earlier copy (listed in
 * `recordFile`) when neither the copy nor its source changed since. Copies get the mtime of their
 * source. Files in `assetsDir` (a path in `dest` and a slash) are always copied and not recorded.
 */
async function copyStaticDir(src: string, dest: string, recordFile: string, assetsDir: string) {
  let previous: Copies = {}
  try {
    previous = JSON.parse(await fs.promises.readFile(recordFile, "utf8"))
  } catch {}
  const copies: Copies = {}
  let changed = false
  // (`dir`: the path of `to` in `dest` and a slash, the prefix of its files' keys in the record)
  const copyDir = async (from: string, to: string, dir: string): Promise<void> => {
    await fs.promises.mkdir(to, { recursive: true })
    const names = await fs.promises.readdir(from)
    const copy = async (name: string) => {
      const file = path.join(from, name)
      // (the output directory inside the source directory, as Vite skips it)
      if (file === dest) return
      const target = path.join(to, name)
      const key = dir + name
      const stats = await fs.promises.stat(file)
      if (stats.isDirectory()) return copyDir(file, target, `${key}/`)
      const existing = await fs.promises.stat(target).catch(() => undefined)
      const known = previous[key]
      if (
        existing?.isFile() &&
        existing.size === stats.size &&
        // (within a millisecond: timestamps lose precision on some file systems and in utimes)
        Math.abs(existing.mtimeMs - stats.mtimeMs) < 1 &&
        // (every write sets a new ctime, and utimes cannot set it: the source is the file that was
        // copied, unchanged, and the copy is the file written then. Not, with the same sizes and
        // mtimes, a public/ restored from a cache (tar, cp -a, rsync), a source replaced from an
        // archive with fixed mtimes, or a symlink switched to another file.)
        known?.[0] === stats.ino &&
        known[1] === stats.ctimeMs &&
        known[2] === existing.ino &&
        known[3] === existing.ctimeMs &&
        // (equal ctimes are ambiguous, as ctime has a coarse granularity: the source may have
        // changed after it was copied)
        stats.ctimeMs < existing.ctimeMs
      ) {
        copies[key] = known
        return
      }
      await fs.promises.copyFile(file, target)
      // (only lets the next build skip the file: without it, the file is copied again)
      await fs.promises.utimes(target, stats.atimeMs / 1000, stats.mtimeMs / 1000).catch(() => {})
      // (the assets dir is emptied before each build, so its copies are never skipped: recording
      // them would rewrite the record on every build)
      if (key.startsWith(assetsDir)) return
      const written = await fs.promises.stat(target)
      // (only if the source path still names the file stat'ed above: copyFile reads by path, so a
      // static/ switched to another tree during the copy, by a symlink or a rename, may have given
      // the copy another file's content, and a switch back would make the record match again)
      const after = await fs.promises.stat(file).catch(() => undefined)
      if (after?.ino === stats.ino && after.ctimeMs === stats.ctimeMs)
        copies[key] = [stats.ino, stats.ctimeMs, written.ino, written.ctimeMs]
      changed = true
    }
    // (32 at a time: thousands of copies at once cost memory and hold up other async fs calls,
    // which share the thread pool)
    let next = 0
    const copyNext = async () => {
      while (next < names.length) await copy(names[next++]!)
    }
    await Promise.all(Array.from({ length: Math.min(32, names.length) }, copyNext))
  }
  await copyDir(src, dest, "")
  // (only when it changed, so that an unchanged build leaves .cache unchanged; after a failed write
  // the next build copies this build's copies again)
  if (changed || Object.keys(copies).length !== Object.keys(previous).length)
    await fs.promises.writeFile(recordFile, JSON.stringify(copies)).catch(() => {})
}

/**
 * Copies the public directory (static/) into the client build's output instead of Vite's
 * copyPublicDir, which copies every file again on each build, synchronously. The copy starts with
 * the build and is done before the bundle is written, so bundle files still replace static/ files
 * of the same name. Unlike Vite's copy (at renderStart), it reads static/ when the build starts: a
 * file that a Vite plugin writes into static/ during the build is not copied (or its version of
 * the previous build is). `build.copyPublicDir` in the site's Vite config keeps Vite's copy.
 * `recordFile` lists the copies, for the next build.
 */
export function staticDirPlugin(recordFile: string): Plugin {
  let copying: Promise<void> | undefined
  return {
    name: "little-gatsby:static-dir",
    apply: "build",
    buildStart() {
      const { root, publicDir, build } = this.environment.config
      if (!build.write || !publicDir || !fs.existsSync(publicDir)) return
      copying = copyStaticDir(
        publicDir,
        path.resolve(root, build.outDir),
        recordFile,
        `${build.assetsDir}/`,
      )
      copying.catch(() => {})
    },
    renderStart: {
      order: "pre",
      async handler() {
        await copying
      },
    },
  }
}
