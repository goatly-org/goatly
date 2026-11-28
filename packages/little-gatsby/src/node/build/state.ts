import fs from "node:fs"
import path from "node:path"
import { BUILD_STATE_PATHS, getCacheLayout, type CacheLayout } from "../cache-layout"
import {
  applyNodeChanges,
  readQueryState,
  writeQueryState,
  type NodeStates,
  type QueryState,
} from "./incremental"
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
  /**
   * The state of a completed build. (A build whose state did not change need not write it: the
   * state read stays true, unless it was marked pending or is the other layout's, see
   * `otherLayoutHtml`.)
   */
  writeHtml(state: HtmlState): void
  /** whether `readHtml` (called before) found the other layout's HTML state (removed by `writeHtml`) */
  otherLayoutHtml(): boolean
  readQueries(): QueryState | null
  /** `pending`: the state written before pages are rendered */
  writeQueries(state: QueryState, options?: { pending?: boolean }): Promise<void>
  /**
   * The state read with the digests of the nodes `changed` replaced by those of `state` (which is
   * the state read otherwise, its generation too): without writing the whole state where the
   * layout would (false: too many changes, `writeQueries` it; the partitioned layout writes the
   * changed partitions, as `writeQueries` does). Exactly `state` is read next.
   */
  writeNodeChanges(state: QueryState, changed: Iterable<string>): boolean
}

/** the most node digests the single layout's patch holds (more: the whole state is written) */
const MAX_PATCHED_NODES = 4096
const PATCH_VERSION = 1

interface LayoutState extends Omit<BuildState, "readHtml" | "otherLayoutHtml"> {
  /** undefined: none on disk, null: unreadable */
  readHtml(): HtmlState | null | undefined
  removeHtml(): void
}

function singleState(cacheDir: string): LayoutState {
  const htmlFile = path.join(cacheDir, BUILD_STATE_PATHS.single.html)
  const queriesFile = path.join(cacheDir, BUILD_STATE_PATHS.single.queries)
  const patchFile = path.join(cacheDir, BUILD_STATE_PATHS.single.queriesPatch)
  /** the nodes of the patch applied to the state read (written again with the next patch) */
  let patched: string[] = []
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
    readQueries() {
      const state = readQueryState(queriesFile)
      patched = state ? applyPatch(patchFile, state) : []
      return state
    },
    async writeQueries(state) {
      await writeQueryState(queriesFile, state)
      // (after the state: a patch of its generation stays valid until then, a new generation does
      // not match it)
      fs.rmSync(patchFile, { force: true })
      patched = []
    },
    writeNodeChanges(state, changed) {
      const ids = new Set(patched)
      for (const id of changed) ids.add(id)
      if (ids.size > MAX_PATCHED_NODES || state.generation === undefined) return false
      const nodes: Record<string, NodeStates[string] | null> = Object.create(null)
      for (const id of ids) nodes[id] = state.nodes[id] ?? null
      const patch = { version: PATCH_VERSION, generation: state.generation, nodes }
      // (not atomic: a torn patch is a broken one, the next build then compares all nodes)
      fs.writeFileSync(patchFile, JSON.stringify(patch))
      patched = [...ids]
      return true
    },
  }
}

/**
 * The node digests a build that changed nothing else recorded next to the single layout's query
 * state, instead of writing all of it again (hundreds of MB for large sites): the nodes it lists
 * (null: deleted) replace those of the state of its generation. Applied to `state`; returns the
 * ids (none when there is no patch for this state).
 */
function applyPatch(file: string, state: QueryState): string[] {
  if (state.generation === undefined) return []
  let data: string
  try {
    data = fs.readFileSync(file, "utf8")
  } catch {
    return []
  }
  let patch
  try {
    patch = JSON.parse(data)
  } catch {}
  // (one of another state, e.g. left by a write of the state that did not remove it)
  if (typeof patch?.generation === "string" && patch.generation !== state.generation) return []
  const changes = new Map<string, [string, string] | null>()
  const valid =
    patch?.version === PATCH_VERSION &&
    patch.nodes &&
    typeof patch.nodes === "object" &&
    Object.entries(patch.nodes).every(
      ([id, node]) =>
        (node === null ||
          (Array.isArray(node) &&
            node.length === 2 &&
            typeof node[0] === "string" &&
            typeof node[1] === "string")) &&
        !!changes.set(id, node as [string, string] | null),
    )
  if (!valid) {
    // a broken patch of this state: its digests are not those of the nodes it vouches for
    // (the next build compares all nodes)
    state.generation = undefined
    return []
  }
  state.nodeCount = applyNodeChanges(
    state.nodes,
    state.nodeCount ?? Object.keys(state.nodes).length,
    changes,
  )
  return [...changes.keys()]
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
    // (the partitions with the changed nodes and the head: what writing the state writes anyway)
    writeNodeChanges(state) {
      writePartitionedQueryState(queriesDir, state)
      return true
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
  let theirsFound = false
  return {
    ...own,
    readHtml() {
      const mine = own.readHtml()
      const theirs = other.readHtml()
      theirsFound = theirs !== undefined
      if (theirs === undefined) return mine ?? null
      if (mine === undefined) return theirs
      return mine && theirs && mergeHtmlStates(mine, theirs)
    },
    writeHtml(state) {
      own.writeHtml(state)
      other.removeHtml()
    },
    otherLayoutHtml: () => theirsFound,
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
