import fs from "node:fs"
import path from "node:path"
import { BUILD_STATE_PATHS, getCacheLayout, type CacheLayout } from "../cache-layout"
import { readQueryState, writeQueryState, type QueryState } from "./incremental"
import {
  markHtmlStatePending,
  readPartitionedHtmlState,
  readPartitionedQueryState,
  writePartitionedHtmlState,
  writePartitionedQueryState,
  type HtmlState,
} from "./partitioned-state"

export type { HtmlState }

/** the state an incremental build keeps for the next one, in the cache layout in effect */
export interface BuildState {
  /** what the previous builds' output was rendered from (null: nothing to trust) */
  readHtml(): HtmlState | null
  /**
   * Before pages are written: until `writeHtml` the state does not describe the output (a failed
   * build leaves newer files) and lists `paths` too (a later successful build cleans up after it).
   */
  markHtmlPending(previous: HtmlState | null, paths: string[]): void
  /** the state of a completed build */
  writeHtml(state: HtmlState): void
  readQueries(): QueryState | null
  /** `pending`: the state written before pages are rendered */
  writeQueries(state: QueryState, options?: { pending?: boolean }): Promise<void>
}

interface LayoutState extends Omit<BuildState, "readHtml"> {
  /** undefined: none on disk, null: unreadable */
  readHtml(): HtmlState | null | undefined
  removeHtml(): void
}

function singleState(cacheDir: string): LayoutState {
  const htmlFile = path.join(cacheDir, BUILD_STATE_PATHS.single.html)
  const queriesFile = path.join(cacheDir, BUILD_STATE_PATHS.single.queries)
  return {
    readHtml() {
      let state
      try {
        state = JSON.parse(fs.readFileSync(htmlFile, "utf8"))
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null
      }
      return typeof state?.ssrHash === "string" && state.pages ? state : null
    },
    markHtmlPending(previous, paths) {
      // the previous pages as they are (without an SSR hash their digests match no page) and the
      // paths they don't list – not a merged copy of a map with an entry per page
      // (a state read from a file whose `pages` is no map: only the paths)
      const map =
        !!previous?.pages && typeof previous.pages === "object" && !Array.isArray(previous.pages)
      const added = map ? paths.filter((p) => !Object.hasOwn(previous.pages, p)) : paths
      let pages = map ? JSON.stringify(previous.pages) : "{}"
      if (added.length) {
        const entries = added.map((p) => `${JSON.stringify(p)}:""`).join(",")
        pages = pages === "{}" ? `{${entries}}` : `${pages.slice(0, -1)},${entries}}`
      }
      fs.writeFileSync(htmlFile, `{"ssrHash":"","pages":${pages}}`)
    },
    writeHtml: (state) => fs.writeFileSync(htmlFile, JSON.stringify(state)),
    removeHtml: () => fs.rmSync(htmlFile, { force: true }),
    readQueries: () => readQueryState(queriesFile),
    writeQueries: (state) => writeQueryState(queriesFile, state),
  }
}

function partitionedState(cacheDir: string): LayoutState {
  const htmlDir = path.join(cacheDir, BUILD_STATE_PATHS.partitioned.html)
  const queriesDir = path.join(cacheDir, BUILD_STATE_PATHS.partitioned.queries)
  return {
    readHtml: () => (fs.existsSync(htmlDir) ? readPartitionedHtmlState(htmlDir) : undefined),
    // (the marker only lists what the state does not: an unchanged build leaves its files as they are)
    markHtmlPending: (previous, paths) =>
      markHtmlStatePending(
        htmlDir,
        paths.filter((p) => !previous || !(p in previous.pages)),
      ),
    writeHtml: (state) => writePartitionedHtmlState(htmlDir, state),
    removeHtml: () => fs.rmSync(htmlDir, { recursive: true, force: true }),
    readQueries: () => readPartitionedQueryState(queriesDir),
    async writeQueries(state, options) {
      writePartitionedQueryState(queriesDir, state, { keepUnlisted: options?.pending })
    },
  }
}

/**
 * The build state of `layout` in `cacheDir`. The other layout's HTML state (a build in that layout
 * ran last) is read too, so the pages it lists are cleaned up, and removed once a build completes.
 */
export function openBuildState(
  cacheDir: string,
  layout: CacheLayout = getCacheLayout(),
): BuildState {
  const own = layout === "partitioned" ? partitionedState(cacheDir) : singleState(cacheDir)
  const other = layout === "partitioned" ? singleState(cacheDir) : partitionedState(cacheDir)
  return {
    ...own,
    readHtml() {
      const mine = own.readHtml()
      const theirs = other.readHtml()
      if (theirs === undefined) return mine ?? null
      if (mine === undefined) return theirs
      return mine && theirs && mergeHtmlStates(mine, theirs)
    },
    writeHtml(state) {
      own.writeHtml(state)
      other.removeHtml()
    },
  }
}

/**
 * Both layouts' states on disk (a build that switched layouts did not complete): neither is known
 * to describe the output, so every page is rendered again and the paths of both are cleaned up,
 * like after a failed build.
 */
function mergeHtmlStates(a: HtmlState, b: HtmlState): HtmlState {
  const pages: Record<string, string> = Object.create(null)
  for (const p of Object.keys(a.pages)) pages[p] = ""
  for (const p of Object.keys(b.pages)) pages[p] = ""
  return { ssrHash: "", pages }
}
