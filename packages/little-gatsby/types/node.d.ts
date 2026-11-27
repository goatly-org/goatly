import type { DataStore, GatsbyConfig, Node, Page } from "./index.js"
export type { DataStore, Node }

export interface BuildOptions {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
  /** reporter transports (override `reporter` in gatsby-config) */
  reporter?:
    | import("./reporter.js").ReporterTransport
    | Array<import("./reporter.js").ReporterTransport>
}
export interface BuildResult {
  pages: number
  /** page queries that ran (the others were unchanged – incremental query running) */
  queries: number
  rendered: number
  skipped: number
  parallelQueries: boolean
  timings: Record<string, number>
  /**
   * wall-clock milliseconds of the predefined build segments (they add up to `timings.total`):
   * bootstrap, staticQueries, queryWorkers, pageQueries, bundle (time waited for it), render,
   * postBuild, finalize
   */
  breakdown: Record<
    | "bootstrap"
    | "staticQueries"
    | "queryWorkers"
    | "pageQueries"
    | "bundle"
    | "render"
    | "postBuild"
    | "finalize",
    number
  >
}
export declare function build(options: BuildOptions): Promise<BuildResult>

export interface DevelopOptions {
  directory: string
  host?: string
  port?: number
  verbose?: boolean
  open?: boolean
  prefixPaths?: boolean
  /** reporter transports (override `reporter` in gatsby-config) */
  reporter?:
    | import("./reporter.js").ReporterTransport
    | Array<import("./reporter.js").ReporterTransport>
}
export declare function develop(
  options: DevelopOptions,
): Promise<{ port: number; close(): Promise<void> }>
export declare function serve(options: {
  directory: string
  host: string
  port: number
  prefixPaths?: boolean
  open?: boolean
}): Promise<unknown>

export interface LogFileDataStoreOptions {
  /** directory of the data and index files (default: `<cacheDir>/data/logfile`) */
  dir?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
  /**
   * about the most bytes of nodes kept decoded per thread, counted as their encoded size (default:
   * 256 MB; 64 MB in query workers): with large nodes (e.g. rich text) `cacheSize` nodes could take
   * gigabytes per thread
   */
  cacheBytes?: number
  /**
   * Writes each persist's records to a new immutable segment file and index changes to new files,
   * instead of appending to one data file (default: on with `cacheLayout: "partitioned"`). Files
   * of earlier builds are never modified, so a layer diff of `.cache` holds only what changed.
   */
  segmented?: boolean
}
/**
 * The default datastore: nodes are msgpack-encoded and appended to a file in `.cache`, read back with
 * positional reads (through the OS page cache, outside the process's memory), with a compact index per
 * thread. Query workers read the same file.
 */
export declare class LogFileDataStore implements DataStore {
  constructor(
    options?: LogFileDataStoreOptions & {
      cacheDir?: string
      /**
       * Open the store without changing its files (inspection tools): load() restores the persisted
       * state without truncating a torn index-log tail or unpersisted data, writes throw, persist()
       * and close() write nothing, and a missing directory is not created. Query workers are always
       * read-only. Experimental (not covered by semver).
       */
      readonly?: boolean
    },
  )
  readonly name: "logfile"
  readonly sharedAcrossThreads: true
  readonly lazy: true
  getNode(id: string): Node | undefined
  getNodesByIds(ids: readonly string[], options?: { cache?: boolean }): Array<Node | undefined>
  getNodeIdsByType(typeName: string): string[]
  getNodeType(id: string): string | undefined
  getNodeParent(id: string): string | null | undefined
  getMaxNodeCounter(): number
  getNodeDigest(id: string): string | undefined
  getTypes(): string[]
  countNodes(typeName?: string): number
  getNodes(): Node[]
  getNodesByType(typeName: string): Node[]
  iterateNodes(): Iterable<Node>
  iterateNodesByType(typeName: string): Iterable<Node>
  setNode(node: Node, oldNode?: Node): void
  deleteNode(node: Node): void
  ready(): Promise<void>
  trimCache(): void
  clear(): void
  load(): Promise<boolean>
  persist(): Promise<void>
  close(): void
  /**
   * A read-only view of the store's internal state, for inspection tools (e.g. a devtools panel).
   * Experimental: not covered by semver. Reading it changes nothing: it does not flush, encode or
   * use the node cache (`value()` reads a node without keeping it).
   */
  inspect(): LogFileInspection
}
/** A record header in the logfile store's data file (see `LogFileDataStore.inspect()`) */
export interface LogFileRecordHeader {
  dataLength: number
  typeIndex: number
  idLength: number
  parentLength: number
  digestLength: number
}
/** see `LogFileDataStore.inspect()` */
export interface LogFileRecordInfo {
  /**
   * offset of the node's latest record (segmented: in the virtual address space of the segments);
   * null: not written yet (pending)
   */
  offset: number | null
  /** index into `types` of the record (or of the pending write) */
  typeIndex: number | null
  /**
   * the file that holds the record (`data-<id>`, or `segment-<id>` when segmented) and where in it;
   * null: not written, or outside the files the index lists
   */
  file: string | null
  fileOffset: number | null
  /** record size in bytes, header included; null: not written, or not readable */
  size: number | null
  header: LogFileRecordHeader | null
  /** a newer version of the node waits in memory (not in the data file yet) */
  pending: boolean
}
/** see `LogFileDataStore.inspect()`: a segment file of a segmented store */
export interface LogFileSegmentInfo {
  /** the file is `segment-<id>` */
  id: string
  /** its first offset in the virtual address space */
  base: number
  /** bytes of it the persisted index covers (the segment this run appends to: bytes written) */
  length: number
  /** bytes of the file (a run that did not persist may have written more than `length`) */
  size: number
  /** bytes of live records */
  live: number
  /** this run appends to it */
  current: boolean
}
/** Experimental (not covered by semver): see `LogFileDataStore.inspect()` */
export interface LogFileInspection {
  dir: string
  readonly: boolean
  /** records in segment files (the `"partitioned"` cache layout) instead of one data file */
  segmented: boolean
  /** the on-disk format version this store reads (an index of another version is not restored) */
  formatVersion: number
  /**
   * changes whenever the store's data or files change (writes, flushes, persist, load, compaction,
   * new record structures); not when reads fill or use the node cache
   */
  version: number
  /** the data file (`data-<dataId>`; null when segmented) and the persisted index snapshot */
  dataId: string | null
  snapshotId: string | null
  /**
   * bytes written to the data file (including records the persisted index does not cover yet);
   * read-only: the persisted length (the data file can be longer). Segmented: the bytes of the
   * segment files
   */
  fileEnd: number
  /**
   * bytes of superseded and deleted records in the data file (segmented: in the segments, and the
   * bytes of segments past what the index covers)
   */
  garbage: number
  /** segmented: the segments by base (empty otherwise) */
  segments: LogFileSegmentInfo[]
  /** writes buffered in memory, not in the data file yet */
  pendingWrites: number
  /** ids set or deleted since the last persist() */
  changed: number
  /** changed since the last persist() or load() */
  dirty: boolean
  /** entries in the index log (segmented: in its files) after the last snapshot */
  logEntries: number
  /**
   * segmented: the index log files of the snapshot that were replayed or written
   * (`index-log-000001-<snapshotId>` up to this number; later ones are not read); 0 otherwise
   */
  logFiles: number
  /** msgpackr shared record structures */
  structures: number
  /** the type table: `typeIndex` of records and addresses indexes it */
  types: string[]
  /** the node cache when inspect() was called (reads change `size` without changing `version`) */
  cache: { size: number; max: number }
  /** all node ids in insertion order (a live iterator: consume it before the store changes) */
  ids(): IterableIterator<string>
  record(id: string): LogFileRecordInfo | undefined
  /**
   * The node's latest value, read without changing the store: no encode, no cache fill, nothing
   * kept. Can be the store's own objects: a cached or pending node, or the working copy of
   * `getNodeForUpdate()` (what the next flush encodes): read only, do not modify.
   */
  value(id: string): Node | undefined
}
/**
 * `api` of the `little-gatsby` Vite plugin (in develop and build): other Vite plugins of the same
 * server reach the running instance through it, e.g.
 * `config.plugins.find((p) => p.name === "little-gatsby")?.api`.
 */
export interface LittleGatsbyVitePluginApi {
  /** increases when a member is added */
  apiVersion: 1
  /** the datastore of this process (the configured one once bootstrap ran) */
  getDataStore(): DataStore
}
/** The logfile datastore (the default) with options: `datastore: logFileDataStore({ cacheSize })` */
export declare function logFileDataStore(
  options?: LogFileDataStoreOptions,
): (ctx: { cacheDir: string; cacheLayout?: "single" | "partitioned" }) => LogFileDataStore
export declare function createContentDigest(input: string | object): string
export declare function createNodeId(id: string, namespace?: string): string
/** Identity helper for typed gatsby-config files */
export declare function defineConfig<T extends GatsbyConfig>(config: T): T
export type { Page }

// ---- renderers (gatsby-config `renderer`) – experimental, the interface may change ------------

export type { RendererDescriptor } from "./index.js"

/** The default export of a renderer module (`RendererDescriptor.module`). */
export type RendererFactory = (
  options: any,
  context: RendererContext,
) => Renderer | Promise<Renderer>

export interface RendererContext {
  /** the site directory */
  root: string
  /** little-gatsby's reporter; the methods can be called detached */
  reporter: {
    info(message: string): void
    warn(message: string): void
    error(message: string, error?: unknown): void
    verbose(message: string): void
  }
}

export interface Renderer {
  name: string
  /** Absolute paths of the runtime modules: `RendererShared`, `RendererServer`, `RendererClient`. */
  runtime: { shared: string; server: string; client: string }
  /** Additions to the Vite config of every stage. */
  vite?(context: RendererViteContext): RendererViteConfig | Promise<RendererViteConfig>
  /** For modules Node (or Bun) loads itself: gatsby-node files, externals of the SSR bundle. */
  nodeHooks?: RendererNodeHooks
  /** Changes whenever the HTML can change while the bundles stay the same (part of the HTML cache key). */
  cacheKey?: string
}

export interface RendererViteContext {
  stage: "develop" | "develop-html" | "build-javascript" | "build-html"
  isBuild: boolean
  root: string
}

export interface RendererViteConfig {
  /** Added after little-gatsby's own plugins. */
  plugins?: any[]
  /** Packages that must resolve to one copy (`resolve.dedupe`). */
  dedupe?: string[]
  /** Specifiers the SSR bundle of a build leaves to the runtime (`ssr.external`). */
  ssrExternal?: string[]
  /** Bare specifiers the renderer provides: `onCreateWebpackConfig` aliases for them are ignored. */
  ownedSpecifiers?: string[]
}

export interface RendererNodeHooks {
  /** Maps a bare specifier to an absolute file, or returns undefined to leave it alone. */
  resolve?(specifier: string): string | undefined
  /** The bare specifiers `resolve` maps (needed on Bun, which has no resolve hook for ESM imports). */
  specifiers?: string[]
  /**
   * Rewrites the source of the files matching `filter` (on Node tested against the absolute path
   * with forward slashes, on Bun it is the `onLoad` filter). `undefined` leaves a file unchanged.
   */
  load?: { filter: RegExp; transform(file: string, code: string): string | undefined }
}

/** How the page's `Head` export gets into `<head>` (see the built-in renderer). */
export type HeadMode = "hoist" | "portal"

/**
 * The runtime modules (`runtime.shared`, `runtime.server`, `runtime.client`) are bundled by Vite.
 * They can import core's runtime as `little-gatsby/runtime/<module>` or `gatsby/runtime/<module>`
 * (an alias, whatever name the site installed little-gatsby under).
 */

/** Exports of `runtime.shared` (bundled into the browser and the SSR bundle). */
export interface RendererShared {
  headMode: HeadMode
  /**
   * Portal head mode: the text of a `<script>`/`<style>` of the `Head` export as the renderer's
   * server writes it; the browser head sync compares the client's text in this form. Default:
   * `</script` / `</style` escaped.
   */
  escapeRawText?: (text: string, tag: "script" | "style") => string
}

export interface RenderedMarkup {
  html: string
  /**
   * Markup the renderer hoisted out of `html`, for `<head>`. Written as it is, without
   * `data-gatsby-head` markers: the browser head sync never touches it.
   */
  head: string
}

/** Exports of `runtime.server`. */
export interface RendererServer {
  renderBody(
    element: import("react").ReactNode,
    options: { ignoreError(error: unknown): boolean },
  ): Promise<RenderedMarkup>
  splitBody(html: string): RenderedMarkup
  /**
   * Portal head mode: the `Head` export. Core marks the head elements of `html` with
   * `data-gatsby-head` (the head sync replaces them on navigation); `head` is for what the renderer
   * keeps in `<head>` itself, e.g. stylesheets with a precedence.
   */
  renderHead(element: import("react").ReactElement): RenderedMarkup
  /**
   * The document (`html.js`) as static markup. `element.props.body` is the page markup, which must
   * appear in the output unchanged; the head placeholders core puts into `headComponents` must keep
   * their exact markup. The result may start with a doctype.
   */
  renderDocument(element: import("react").ReactElement): string
}

/** React 19's `onCaughtError` / `onUncaughtError` root option (`errorBoundary`: caught errors only). */
export type RootErrorHandler = (
  error: unknown,
  errorInfo: { componentStack?: string | null; errorBoundary?: unknown },
) => void

/** Exports of `runtime.client`. */
export interface RendererClient {
  mount(
    element: import("react").ReactElement,
    container: Element,
    options: {
      /** `kind: "warning"` shows the issue as a warning in the develop hydration report */
      onRecoverableError(
        error: unknown,
        info?: { componentStack?: string; kind?: "error" | "warning" },
      ): void
      /**
       * Root options for the `onCaughtError` / `onUncaughtError` browser APIs (hydration and an
       * empty container). `undefined` when no plugin implements the API: keep the default reporting.
       */
      onCaughtError?: RootErrorHandler
      onUncaughtError?: RootErrorHandler
    },
  ): void
}
