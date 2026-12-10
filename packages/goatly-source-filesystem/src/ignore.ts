import type fs from "node:fs"
import path from "node:path"
import picomatch from "picomatch"

/** an entry of the `ignore` option: a glob or path, a regular expression or a function */
export type Matcher = string | RegExp | ((path: string, stats?: fs.Stats) => boolean)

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

const unix = (p: string) => p.replace(/\\/g, "/")

/**
 * Whether a path is ignored, with the rules of the chokidar 3 that gatsby-source-filesystem passes
 * the `ignore` option to (the same as goatly's chokidar replacement, src/node/compat/chokidar-shim.ts):
 * globs match whole paths, with dotfiles; a relative glob is not resolved (chokidar has no `cwd`
 * here), so it matches no absolute path; a plain path also ignores everything below it; `!` negates.
 */
export function createIgnoreMatcher(ignored: Matcher[]): (p: string, stats?: fs.Stats) => boolean {
  const positive: Array<(p: string, stats?: fs.Stats) => boolean> = []
  const negative: Array<(p: string) => boolean> = []
  const add = (pattern: string, target: Array<(p: string) => boolean>) => {
    const glob = picomatch(pattern, { dot: true })
    target.push((p) => p === pattern || glob(p))
  }
  for (const matcher of ignored) {
    if (typeof matcher === "function") positive.push(matcher)
    else if (matcher instanceof RegExp) positive.push((p) => matcher.test(p))
    else if (typeof matcher === "string") {
      const negated = matcher.startsWith("!")
      const raw = negated ? matcher.slice(1) : matcher
      const pattern = unix(path.isAbsolute(raw) ? raw : path.join("", raw))
      if (negated) {
        add(pattern, negative)
        continue
      }
      add(pattern, positive)
      if (!picomatch.scan(pattern).isGlob) add(`${pattern}/**`, positive)
    }
  }
  return (p, stats) => {
    const normalized = unix(p)
    if (negative.some((m) => m(normalized))) return false
    return positive.some((m) => m(normalized, stats))
  }
}
