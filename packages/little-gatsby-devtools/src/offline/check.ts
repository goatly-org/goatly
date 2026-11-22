import fs from "node:fs"
import type { StoreFacts } from "./preflight"
import type { QueryTarget } from "./queries"

// A consistency check of a store opened offline, in levels:
// 0. files: the index, the data file and its persisted length, the index log, leftovers
// 1. index and record headers: every record inside the persisted length, headers agreeing with the
//    index (type, id, parent and digest lengths), no overlapping records, the live bytes adding up,
//    parents existing (record bounds are checked before any value is read)
// 2. values (decode): every value decodes and agrees with the index (id, type, digest, parent),
//    children exist and name it as their parent, counters, owners

export type Severity = "error" | "warning"

export interface CheckIssue {
  code: string
  severity: Severity
  /** what is wrong, with the first case */
  message: string
  /** the first node ids it applies to (file names for the files' issues; at most maxIds) */
  ids: string[]
  /** how many cases */
  count: number
}

export interface CheckReport {
  /** no errors (warnings allowed) */
  ok: boolean
  /** 1: files, index and headers; 2: values too (decode) */
  level: 1 | 2
  nodes: number
  /** cases of error and warning issues */
  errors: number
  warnings: number
  /** errors first, then by code */
  issues: CheckIssue[]
  /** milliseconds per level (decode: null when not run) */
  timings: { files: number; index: number; decode: number | null }
}

export interface CheckOptions {
  /** level 2: read every value */
  decode?: boolean
  /** the most ids listed per issue (default 100) */
  maxIds?: number
}

/** what check reads of an opened store (an `OfflineStore`) */
export interface CheckTarget extends QueryTarget {
  facts: StoreFacts
}

const SEVERITY: Record<string, Severity> = {
  INDEX_FORMAT: "error",
  DATA_MISSING: "error",
  DATA_SHORT: "error",
  TORN_LOG: "warning",
  UNPERSISTED_DATA: "warning",
  LEFTOVER_FILES: "warning",
  BUILD_NOT_PERSISTED: "warning",
  RECORD_OUT_OF_BOUNDS: "error",
  HEADER_TYPE: "error",
  HEADER_ID_LENGTH: "error",
  HEADER_PARENT_LENGTH: "error",
  HEADER_DIGEST_LENGTH: "error",
  RECORD_OVERLAP: "error",
  LIVE_BYTES: "error",
  MISSING_PARENT: "error",
  DECODE_FAILED: "error",
  ID_MISMATCH: "error",
  TYPE_MISMATCH: "error",
  DIGEST_MISMATCH: "error",
  PARENT_MISMATCH: "error",
  MISSING_CHILD: "error",
  CHILD_PARENT_MISMATCH: "warning",
  COUNTER_ABOVE_MAX: "error",
  MISSING_OWNER: "warning",
}

/** the codes check reports, with their severity */
export const CHECK_CODES: Readonly<Record<string, Severity>> = SEVERITY

const own = (object: unknown, key: string): unknown => {
  if (typeof object !== "object" || object === null) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && "value" in descriptor ? descriptor.value : undefined
}

/** checks the store's consistency (reads only) */
export function check(target: CheckTarget, options: CheckOptions = {}): CheckReport {
  const { store, source, facts } = target
  const maxIds = options.maxIds ?? 100
  const found = new Map<string, { message: string; ids: string[]; count: number }>()
  const report = (code: string, message: string, id?: string) => {
    let issue = found.get(code)
    if (!issue) found.set(code, (issue = { message, ids: [], count: 0 }))
    issue.count++
    if (id !== undefined && issue.ids.length < maxIds) issue.ids.push(id)
  }

  // ---- 0: files
  let started = performance.now()
  const inspection = store.inspect()
  const { index, log, dataFile, persistedLength } = facts
  if (index && (!index.magic || index.version !== inspection.formatVersion))
    report(
      "INDEX_FORMAT",
      `the index is not of format ${inspection.formatVersion} (${index.magic ? `format ${index.version}` : "no index magic"})`,
    )
  if (dataFile && !dataFile.exists)
    report("DATA_MISSING", `the data file ${dataFile.name} is missing`, dataFile.name)
  else if (dataFile?.size != null && persistedLength !== null && dataFile.size < persistedLength)
    report(
      "DATA_SHORT",
      `${dataFile.name} holds ${dataFile.size} bytes, the persisted state needs ${persistedLength}`,
      dataFile.name,
    )
  if (log && log.tornBytes > 0 && log.snapshotMatches)
    report(
      "TORN_LOG",
      `the index log ends with ${log.tornBytes} bytes of an incompletely written entry (ignored; a writer truncates them)`,
      "index-log",
    )
  if (source.unpersistedBytes)
    report(
      "UNPERSISTED_DATA",
      `${source.unpersistedBytes} bytes of the data file are past the persisted length: a run wrote without persisting (not shown; a writer truncates them)`,
      dataFile?.name,
    )
  const current = inspection.dataId === null ? null : `data-${inspection.dataId}`
  for (const file of facts.dataFiles)
    if (file.name !== current)
      report(
        "LEFTOVER_FILES",
        "files of an earlier data file or snapshot write (removed by the next persist)",
        file.name,
      )
  for (const name of leftoverTemps(facts))
    report(
      "LEFTOVER_FILES",
      "files of an earlier data file or snapshot write (removed by the next persist)",
      name,
    )
  if (source.buildPersisted === false)
    report(
      "BUILD_NOT_PERSISTED",
      "the last build did not finish persisting (no .cache/data/nodes-generation)",
    )
  const files = performance.now() - started

  // ---- 1: index and headers
  started = performance.now()
  const { fileEnd, garbage } = inspection
  const records: { offset: number; size: number; id: string }[] = []
  /** ids whose record is out of bounds: their values are not read */
  const unsafe = new Set<string>()
  let nodes = 0
  for (const id of inspection.ids()) {
    nodes++
    const record = inspection.record(id)
    if (!record || record.offset === null) continue
    const { offset, header, size } = record
    if (!header || size === null || offset + size > fileEnd) {
      unsafe.add(id)
      report(
        "RECORD_OUT_OF_BOUNDS",
        `records extend past the persisted length ${fileEnd} (first: ${id} at ${offset}${size === null ? "" : `, ${size} bytes`})`,
        id,
      )
      continue
    }
    records.push({ offset, size, id })
    if (header.typeIndex !== record.typeIndex) {
      unsafe.add(id)
      report(
        "HEADER_TYPE",
        `record headers name another type than the index (first: ${id}: ${header.typeIndex} ≠ ${record.typeIndex})`,
        id,
      )
    }
    if (header.idLength !== Buffer.byteLength(id)) {
      unsafe.add(id)
      report(
        "HEADER_ID_LENGTH",
        `record headers hold an id of another length (first: ${id}: ${header.idLength} bytes, the id has ${Buffer.byteLength(id)})`,
        id,
      )
    }
    const parent = store.getNodeParent(id) ?? null
    const parentLength = parent === null ? 0 : Buffer.byteLength(parent)
    if (header.parentLength !== parentLength)
      report(
        "HEADER_PARENT_LENGTH",
        `record headers hold a parent id of another length than the index's (first: ${id}: ${header.parentLength} ≠ ${parentLength})`,
        id,
      )
    const digest = store.getNodeDigest(id)
    const digestLength = digest === undefined ? 0 : Buffer.byteLength(digest)
    if (header.digestLength !== digestLength)
      report(
        "HEADER_DIGEST_LENGTH",
        `record headers hold a digest of another length than the index's (first: ${id}: ${header.digestLength} ≠ ${digestLength})`,
        id,
      )
    if (parent !== null && store.getNodeType(parent) === undefined)
      report(
        "MISSING_PARENT",
        `nodes name a parent that does not exist (first: ${id} → ${parent})`,
        id,
      )
  }
  records.sort((a, b) => a.offset - b.offset)
  let live = 0
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    live += record.size
    const previous = records[i - 1]
    if (previous && previous.offset + previous.size > record.offset)
      report(
        "RECORD_OVERLAP",
        `records overlap (first: ${previous.id} at ${previous.offset} and ${record.id} at ${record.offset})`,
        record.id,
      )
  }
  if (!found.has("RECORD_OUT_OF_BOUNDS") && live !== fileEnd - garbage)
    report(
      "LIVE_BYTES",
      `the live records hold ${live} bytes; the index says ${fileEnd - garbage} (persisted length ${fileEnd} - garbage ${garbage})`,
    )
  const indexMs = performance.now() - started

  // ---- 2: values
  let decode: number | null = null
  if (options.decode) {
    started = performance.now()
    const maxCounter = store.getMaxNodeCounter()
    for (const id of inspection.ids()) {
      if (unsafe.has(id)) continue
      let value: unknown
      try {
        value = inspection.value(id)
      } catch (error) {
        report(
          "DECODE_FAILED",
          `values could not be decoded (first: ${id} at ${inspection.record(id)?.offset}: ${(error as Error).message})`,
          id,
        )
        continue
      }
      if (typeof value !== "object" || value === null) {
        report("DECODE_FAILED", `values are not objects (first: ${id})`, id)
        continue
      }
      const valueId = own(value, "id")
      if (valueId !== id)
        report("ID_MISMATCH", `values hold another id (first: ${id}: ${String(valueId)})`, id)
      const internal = own(value, "internal")
      const type = own(internal, "type")
      const indexType = store.getNodeType(id)
      if (type !== indexType)
        report(
          "TYPE_MISMATCH",
          `values have another internal.type than the index (first: ${id}: ${String(type)} ≠ ${indexType})`,
          id,
        )
      const contentDigest = own(internal, "contentDigest")
      const digest = store.getNodeDigest(id)
      if ((typeof contentDigest === "string" ? contentDigest : undefined) !== digest)
        report(
          "DIGEST_MISMATCH",
          `values have another internal.contentDigest than the index (first: ${id}: ${String(contentDigest)} ≠ ${digest})`,
          id,
        )
      const parent = own(value, "parent") ?? null
      const indexParent = store.getNodeParent(id) ?? null
      if (parent !== indexParent)
        report(
          "PARENT_MISMATCH",
          `values name another parent than the index (first: ${id}: ${String(parent)} ≠ ${indexParent})`,
          id,
        )
      const children = own(value, "children")
      if (Array.isArray(children))
        for (const child of children) {
          if (typeof child !== "string") continue
          if (store.getNodeType(child) === undefined)
            report(
              "MISSING_CHILD",
              `values list children that do not exist (first: ${id} → ${child})`,
              id,
            )
          else if (store.getNodeParent(child) !== id)
            report(
              "CHILD_PARENT_MISMATCH",
              `children name another parent (first: ${child}, a child of ${id}, names ${store.getNodeParent(child) ?? "none"})`,
              child,
            )
        }
      const counter = own(internal, "counter")
      if (typeof counter === "number" && counter > maxCounter)
        report(
          "COUNTER_ABOVE_MAX",
          `internal.counter is above the store's highest counter ${maxCounter} (first: ${id}: ${counter})`,
          id,
        )
      if (typeof own(internal, "owner") !== "string")
        report("MISSING_OWNER", `nodes have no internal.owner (first: ${id})`, id)
    }
    decode = performance.now() - started
  }

  const issues: CheckIssue[] = [...found].map(([code, issue]) => ({
    code,
    severity: SEVERITY[code] ?? "error",
    ...issue,
  }))
  issues.sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
  )
  const sum = (severity: Severity) =>
    issues.filter((i) => i.severity === severity).reduce((n, i) => n + i.count, 0)
  const errors = sum("error")
  return {
    ok: errors === 0,
    level: options.decode ? 2 : 1,
    nodes,
    errors,
    warnings: sum("warning"),
    issues,
    timings: {
      files: round(files),
      index: round(indexMs),
      decode: decode === null ? null : round(decode),
    },
  }
}

const round = (ms: number) => Math.round(ms * 10) / 10

/** snapshot temp files left in the store directory (index.<n>.tmp) */
function leftoverTemps(facts: StoreFacts): string[] {
  try {
    return fs
      .readdirSync(facts.dir)
      .filter((name) => name.startsWith("index.") && name.endsWith(".tmp"))
      .sort()
  } catch {
    return []
  }
}
