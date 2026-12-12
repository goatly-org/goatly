import type fs from "node:fs"
import path from "node:path"
import picomatch from "picomatch"

type IsIgnored = (path: string, stats?: fs.Stats) => boolean

/** an entry of the `ignore` option: a glob or path, a regular expression or a function */
export type Matcher = string | RegExp | IsIgnored

/** what gatsby-source-filesystem 5.16 never sources, before the `ignore` option */
export const DEFAULT_IGNORES: Matcher[] = [
  `**/*.un~`,
  `**/.DS_Store`,
  `**/.gitignore`,
  `**/.npmignore`,
  `**/.babelrc`,
  `**/yarn.lock`,
  `**/bower_components`,
  `**/node_modules`,
  `../**/dist/**`,
]

/**
 * Editors' temporary files (`.x.md.swp`, `x.md~`, `.subl*.tmp`), which chokidar 3 never reports
 * with its `atomic` option, on by default (but not with fsevents, on macOS): tested on the whole path
 */
const EDITOR_TEMPORARY = /\..*\.(sw[px])$|~$|\.subl.*\.tmp/

/** chokidar 3's forward slashes, with a leading `//` kept (a network path) */
export function toUnix(p: string): string {
  const str = p.replace(/\\/g, `/`)
  const unix = str.replace(/\/{2,}/g, `/`)
  return str.startsWith(`//`) ? `/${unix}` : unix
}

export interface IgnoreMatcher extends IsIgnored {
  /**
   * For the first scan: whether chokidar 3 skips an entry, which calls the `ignore` option's
   * functions with its lstat (not for the root), with no stats and with its stat
   */
  scan(path: string, lstat: fs.Stats | undefined, stat: fs.Stats): boolean
}

/**
 * Whether a path is ignored, with the rules of the chokidar 3 that gatsby-source-filesystem passes
 * the `ignore` option to (the same as goatly's chokidar replacement, src/node/compat/chokidar-shim.ts):
 * strings are normalized (`a/../b`, `//`), globs match whole paths, with dotfiles; a relative glob is
 * not resolved (chokidar has no `cwd` here), so it matches no absolute path; a plain path also
 * ignores everything below it; `!` negates; functions get the path with forward slashes and the
 * stats chokidar has, if any.
 */
export function createIgnoreMatcher(ignored: Matcher[]): IgnoreMatcher {
  const patterns: Array<(p: string) => boolean> = []
  const negative: Array<(p: string) => boolean> = []
  const functions: IsIgnored[] = []
  const add = (pattern: string, target: Array<(p: string) => boolean>) => {
    const glob = picomatch(pattern, { dot: true })
    target.push((p) => p === pattern || glob(p))
  }
  for (const matcher of ignored) {
    if (typeof matcher === `function`) functions.push(matcher)
    else if (matcher instanceof RegExp) patterns.push((p) => matcher.test(p))
    else if (typeof matcher === `string`) {
      const normalized = toUnix(path.normalize(toUnix(matcher)))
      if (normalized.startsWith(`!`)) {
        add(normalized.slice(1), negative)
        continue
      }
      add(normalized, patterns)
      if (!picomatch.scan(normalized).isGlob) add(`${normalized}/**`, patterns)
    }
  }
  /** whether the path is ignored whatever its stats, and how the functions decide otherwise */
  const byPath = (p: string): boolean | string => {
    if (EDITOR_TEMPORARY.test(p)) return true
    const unix = toUnix(p)
    if (negative.some((m) => m(unix))) return false
    if (patterns.some((m) => m(unix))) return true
    return unix
  }
  const isIgnored: IgnoreMatcher = (p, stats) => {
    const unix = byPath(p)
    return typeof unix === `boolean` ? unix : functions.some((f) => f(unix, stats))
  }
  isIgnored.scan = (p, lstat, stat) => {
    const unix = byPath(p)
    if (typeof unix === `boolean`) return unix
    return (
      (lstat !== undefined && functions.some((f) => f(unix, lstat))) ||
      functions.some((f) => f(unix)) ||
      functions.some((f) => f(unix, stat))
    )
  }
  return isIgnored
}
