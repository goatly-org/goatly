import fs from "node:fs"
import path from "node:path"
import { BUILD_STATE_PATHS } from "../cache-layout"
import type { QueryState } from "./incremental"
import {
  markHtmlStatePending,
  readPartitionedHtmlState,
  readPartitionedQueryState,
  writePartitionedHtmlState,
  writePartitionedQueryState,
  type HtmlState,
} from "./partitioned-state"

export type { HtmlState }

/**
 * The state an incremental build keeps for the next one: partition files that are only written when
 * their content changed (see partitioned-state.ts)
 */
export interface BuildState {
  /** what the previous builds' output was rendered from (null: nothing to trust) */
  readHtml(): HtmlState | null
  /**
   * Before pages are written: until `writeHtml` the state does not describe the output (a failed
   * build leaves newer files) and lists `paths` too (a later successful build cleans up after it).
   */
  markHtmlPending(previous: HtmlState | null, paths: string[]): void
  /**
   * The state of a completed build. (A build whose state did not change need not write it: the
   * state read stays true, unless it was marked pending.)
   */
  writeHtml(state: HtmlState): void
  readQueries(): QueryState | null
  /** `pending`: the state written before pages are rendered */
  writeQueries(state: QueryState, options?: { pending?: boolean }): Promise<void>
  /**
   * The state read with the digests of the nodes `changed` replaced by those of `state` (which is
   * the state read otherwise, its generation too): writes the changed partitions, as
   * `writeQueries` does. Exactly `state` is read next. (false: `writeQueries` it instead.)
   */
  writeNodeChanges(state: QueryState, changed: Iterable<string>): boolean
}

/** the build state in `cacheDir` */
export function openBuildState(cacheDir: string): BuildState {
  const htmlDir = path.join(cacheDir, BUILD_STATE_PATHS.html)
  const queriesDir = path.join(cacheDir, BUILD_STATE_PATHS.queries)
  return {
    readHtml: () => (fs.existsSync(htmlDir) ? readPartitionedHtmlState(htmlDir) : null),
    // (the marker only lists what the state does not: an unchanged build leaves its files as they are)
    markHtmlPending: (previous, paths) =>
      markHtmlStatePending(
        htmlDir,
        paths.filter((p) => !previous || !(p in previous.pages)),
      ),
    writeHtml: (state) => writePartitionedHtmlState(htmlDir, state),
    readQueries: () => readPartitionedQueryState(queriesDir),
    async writeQueries(state, options) {
      writePartitionedQueryState(queriesDir, state, { keepUnlisted: options?.pending })
    },
    // (the partitions with the changed nodes and the head: what writing the state writes anyway)
    writeNodeChanges(state) {
      writePartitionedQueryState(queriesDir, state)
      return true
    },
  }
}
