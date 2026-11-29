// The RPC contract between the panel (src/client) and the Node side: types and constants only.
// Every function is a devframe `query` with plain JSON arguments and results (node values as
// `Shown` trees); errors are `Error`s whose message starts with a code: `NOT_FOUND: …`,
// `UNSUPPORTED: …`, `BAD_INPUT: …`, `STALE: …` (the node changed since the `revision` a call names).

import type {
  LogFileRecordHeader as RecordHeader,
  LogFileRecordInfo as RecordInfo,
  LogFileSegmentInfo as SegmentInfo,
} from "goatly/node"

export type { RecordHeader, RecordInfo, SegmentInfo }

/** devframe id: dock id, base path `/__goatly-datastore/`, RPC and shared state prefix */
export const ID = "goatly-datastore"

export const RPC = {
  summary: "goatly-datastore:summary",
  nodes: "goatly-datastore:nodes",
  node: "goatly-datastore:node",
  value: "goatly-datastore:value",
  nodeJson: "goatly-datastore:node-json",
} as const

/** shared state key: holds a `LiveState` */
export const STATE_KEY = "goatly-datastore:state"

/** msgpackr's limit of shared record structures (the logfile store's codec) */
export const MAX_STRUCTURES = 8160

/** limits of the `Shown` serializer (see `Shown`; budget: values per response) */
export const SHOW_LIMITS = { depth: 6, items: 100, string: 1000, budget: 5000 } as const

/** the most rows of a `nodes` page */
export const MAX_PAGE = 500
/** the most children listed in a `NodeDetail` */
export const MAX_CHILDREN = 500
/** the most bytes of `nodeJson` */
export const MAX_JSON = 5 * 1024 * 1024
/** the most characters of a string that `value()` loads (a string at its path is not cut at
 * SHOW_LIMITS.string) */
export const MAX_STRING = 1024 * 1024

/**
 * Identifies a state of the store. `version` is the logfile store's change counter (null for other
 * stores); every response carries the stamp it was computed at.
 */
export interface Stamp {
  version: number | null
  nodes: number
  dataId: string | null
}

/** shared state: updated by the Node side whenever the store changed (polled about every second) */
export interface LiveState {
  stamp: Stamp
  /** Date.now() of the last change seen */
  changedAt: number
}

export interface TypeRow {
  type: string
  count: number
  /** index in the logfile store's type table (null: other stores) */
  typeIndex: number | null
}

export interface FileRow {
  name: string
  size: number
  /**
   * data: the data file of the store (`data-<dataId>`); stale-data: another data file (an earlier
   * run's or a compaction's, removed by the next persist); segment / stale-segment: a segment file
   * the index lists / does not list (a segmented store: compacted, or of a run that did not
   * persist); index / index-log: the persisted index (segmented: the log files of its snapshot);
   * stale-index-log: a log file of another snapshot, or one after a log file that is missing or
   * unreadable (not read); temp: a temporary file of an index write; other
   */
  role:
    | "data"
    | "stale-data"
    | "segment"
    | "stale-segment"
    | "index"
    | "index-log"
    | "stale-index-log"
    | "temp"
    | "other"
}

export interface LogFileSummary {
  dir: string
  /** records in segment files (the "partitioned" cache layout) instead of one data file */
  segmented: boolean
  /** null when segmented */
  dataId: string | null
  snapshotId: string | null
  /** bytes written to the data file (segmented: the bytes of the segment files) */
  fileEnd: number
  /** bytes of superseded and deleted records */
  garbage: number
  liveBytes: number
  garbageShare: number
  /** segmented: the segments the index lists, by base (empty otherwise) */
  segments: SegmentInfo[]
  pendingWrites: number
  changed: number
  dirty: boolean
  logEntries: number
  structures: number
  maxStructures: number
  cache: { size: number; max: number }
  /** files of the store's directory, by name (empty when it does not exist yet) */
  files: FileRow[]
}

/**
 * Where the store comes from: the datastore of a develop process (live), or a logfile store saved
 * on disk and opened read-only by the `goatly-devtools` CLI (offline)
 */
export type SourceInfo =
  | { mode: "live" }
  | {
      mode: "offline"
      input: string
      /** the logfile store directory opened */
      location: string
      readonly: true
      /** `version` of .cache/goatly-cache.json (null: unknown, or not in the input) */
      writerVersion: string | null
      /**
       * .cache/data/nodes-generation exists: a completed build saved the store last (false: develop or
       * an unfinished build did; null: unknown)
       */
      buildPersisted: boolean | null
      /**
       * bytes of the data file past the persisted length (segmented: past each segment's): a run
       * that did not persist (null: unknown). Segment files the index does not list and index log
       * files that are not read are in `notes`.
       */
      unpersistedBytes: number | null
      notes: string[]
      openedAt: number
    }

export interface Summary {
  stamp: Stamp
  /** the datastore's `name` (e.g. "logfile", "sqlite"), or "custom" when it has none */
  store: string
  /** true for the logfile store with `inspect()`: records, bytes and pending writes are shown */
  inspectable: boolean
  nodes: number
  maxCounter: number | null
  /** sorted by type name */
  types: TypeRow[]
  logfile: LogFileSummary | null
  /** what the store supports: listing node ids (needs `getNodeIdsByType`) */
  canListNodes: boolean
  source: SourceInfo
}

/** pending: a newer version waits in memory; written: the latest version is in the data file */
export type NodeStatus = "all" | "pending" | "written"

export interface NodesQuery {
  /** only nodes of this type (all types when empty) */
  type?: string
  /** case-insensitive substring of the id; an exact id match is the first row */
  search?: string
  /** logfile store only (other stores: "all") */
  status?: NodeStatus
  offset?: number
  /** 1 to MAX_PAGE (default 100) */
  limit?: number
}

export interface NodeRow {
  id: string
  type: string | null
  parent: string | null
  digest: string | null
  /** record offset and size in the data file (logfile store; null: not written or other stores) */
  offset: number | null
  size: number | null
  pending: boolean
}

export interface NodesPage {
  stamp: Stamp
  /** matching nodes, in insertion order (other stores: grouped by type) */
  total: number
  offset: number
  limit: number
  rows: NodeRow[]
}

export interface NodeRef {
  id: string
  exists: boolean
  type: string | null
}

export interface ChildRef extends NodeRef {
  /** the child's parent is this node */
  parentMatches: boolean
}

export interface NodeDetail {
  stamp: Stamp
  id: string
  type: string | null
  /** `internal.owner` of the value */
  owner: string | null
  /** digest from the store's index (`getNodeDigest`) */
  digest: string | null
  /** `internal.contentDigest` of the value (differs from `digest` only if the store is inconsistent) */
  contentDigest: string | null
  /** null: no parent */
  parent: NodeRef | null
  /** from the value's `children` (the first MAX_CHILDREN) */
  children: ChildRef[]
  childrenTotal: number
  /** logfile store only */
  record: RecordInfo | null
  /**
   * identifies this version of the node (its record, digest and, while it is pending, the store's
   * version): pass it to `value()` so parts loaded later come from the same version
   */
  revision: string
  value: Shown
}

/**
 * A step into a value: an object key (string), an array or set index (number), or for a Map the
 * entry index (number) followed by 0 (the key) or 1 (the value).
 */
export type PathSegment = string | number

export interface ValueQuery {
  id: string
  /** where in the node value ([] = the node); a string there is shown up to MAX_STRING characters */
  path: PathSegment[]
  /** for arrays, sets, maps and objects: the first item to show (default 0) */
  offset?: number
  /** the `revision` of the NodeDetail the path comes from: a STALE error when the node changed */
  revision?: string
}

export interface NodeJson {
  /**
   * JSON of the node value (BigInt as string, Map as object, Set as array, bytes as base64); an
   * object that appeared earlier is the string "[Shared: <path>]", or "[Circular: <path>]" inside
   * itself (`$` is the node, e.g. `$.a[0]`)
   */
  json: string
  /** cut at MAX_JSON bytes */
  truncated: boolean
}

/**
 * A value as the panel shows it. Containers list at most SHOW_LIMITS.items children from `offset`
 * (`more` = how many follow); strings are cut at SHOW_LIMITS.string characters (`len` is the full
 * length); below SHOW_LIMITS.depth levels, or when the response budget is spent, a value is
 * `elided` and can be loaded with `value({ id, path })`. A value that appeared earlier in the same
 * node (a cycle or a shared reference) is a `ref` to the path where it is shown.
 */
export type Shown =
  | { t: "null" }
  | { t: "undefined" }
  | { t: "bool"; v: boolean }
  | { t: "num"; v: number }
  /** numbers JSON can't hold */
  | { t: "num"; special: "NaN" | "Infinity" | "-Infinity" | "-0" }
  | { t: "bigint"; v: string }
  | { t: "str"; v: string; len: number }
  /** ISO string; null: an invalid date */
  | { t: "date"; v: string | null }
  | { t: "regexp"; v: string }
  /** Buffer, Uint8Array and other typed arrays / ArrayBuffers: hex of the first 64 bytes */
  | { t: "bytes"; ctor: string; len: number; hex: string }
  | { t: "arr"; len: number; offset: number; items: Shown[]; more: number }
  /** `ctor`: the constructor name of a class instance (absent for plain objects) */
  | {
      t: "obj"
      ctor?: string
      size: number
      offset: number
      entries: Array<[key: string, value: Shown]>
      more: number
    }
  | {
      t: "map"
      size: number
      offset: number
      entries: Array<[key: Shown, value: Shown]>
      more: number
    }
  | { t: "set"; size: number; offset: number; items: Shown[]; more: number }
  | { t: "error"; name: string; message: string }
  | { t: "ref"; path: PathSegment[] }
  /** not shown here: load it with `value()` at its path; `preview` is a short description */
  | { t: "elided"; kind: "depth" | "budget"; preview: string }
  /** functions, symbols and anything else */
  | { t: "other"; v: string }

export interface DatastoreRpc {
  [RPC.summary]: () => Summary
  [RPC.nodes]: (query: NodesQuery) => NodesPage
  /** null: no node with this id */
  [RPC.node]: (query: { id: string }) => NodeDetail | null
  /** null: no node with this id; NOT_FOUND error: the path does not exist in the value */
  [RPC.value]: (query: ValueQuery) => { stamp: Stamp; value: Shown } | null
  [RPC.nodeJson]: (query: { id: string }) => NodeJson | null
}
