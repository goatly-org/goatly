import type { RecordHeader } from "../protocol"
import { own } from "../handlers"
import type { QueryTarget } from "./queries"

// A consistency check of a store opened offline:
// - files and the index's record headers: unpersisted data, leftovers, every record inside the
//   persisted length, headers agreeing with the index, no overlaps, the live bytes adding up,
//   parents existing (record bounds are checked before any value is read)
// - with decode: every value decodes and agrees with the index (id, type, digest, parent), children
//   exist and name it as their parent, counters, owners

export type Severity = "error" | "warning"

export interface CheckIssue {
  code: string
  severity: Severity
  /** what is wrong, with the first case */
  message: string
  /** the first node ids it applies to (file names for the files' issues; at most MAX_IDS) */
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
}

const MAX_IDS = 100
/** the codes that are warnings (the others are errors) */
const WARNINGS = new Set([
  "UNPERSISTED_DATA",
  "LEFTOVER_FILES",
  "BUILD_NOT_PERSISTED",
  "CHILD_PARENT_MISMATCH",
  "MISSING_OWNER",
])

/** checks the store's consistency (reads only) */
export function check(target: QueryTarget, options: { decode?: boolean } = {}): CheckReport {
  const { store, source } = target
  const found = new Map<string, { message: string; ids: string[]; count: number }>()
  const report = (code: string, message: string, id?: string) => {
    let issue = found.get(code)
    if (!issue) found.set(code, (issue = { message, ids: [], count: 0 }))
    issue.count++
    if (id !== undefined && issue.ids.length < MAX_IDS) issue.ids.push(id)
  }

  const inspection = store.inspect()
  const files = target.handlers.summary().logfile?.files ?? []
  if (source.unpersistedBytes)
    report(
      "UNPERSISTED_DATA",
      `${source.unpersistedBytes} bytes of the data file are past the persisted length: a run wrote without persisting (not shown; a writer truncates them)`,
      `data-${inspection.dataId}`,
    )
  for (const file of files)
    if (file.role === "stale-data" || file.role === "temp")
      report(
        "LEFTOVER_FILES",
        "files of an earlier data file or snapshot write (removed by the next persist)",
        file.name,
      )
  if (source.buildPersisted === false)
    report(
      "BUILD_NOT_PERSISTED",
      "the last build did not finish persisting (no .cache/data/nodes-generation)",
    )

  const { fileEnd, garbage } = inspection
  const records: { offset: number; size: number; id: string }[] = []
  /** ids whose record is out of bounds or disagrees with the index: their values are not read */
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
    const parent = store.getNodeParent(id) ?? null
    const digest = store.getNodeDigest(id)
    const expected: [keyof RecordHeader, number | null][] = [
      ["typeIndex", record.typeIndex],
      ["idLength", Buffer.byteLength(id)],
      ["parentLength", parent === null ? 0 : Buffer.byteLength(parent)],
      ["digestLength", digest === undefined ? 0 : Buffer.byteLength(digest)],
    ]
    const wrong = expected.find(([field, value]) => header[field] !== value)
    if (wrong) {
      unsafe.add(id)
      report(
        "HEADER_MISMATCH",
        `record headers disagree with the index (first: ${id}: ${wrong[0]} ${header[wrong[0]]} ≠ ${wrong[1]})`,
        id,
      )
    }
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

  if (options.decode) {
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
  }

  const issues: CheckIssue[] = [...found].map(([code, issue]) => ({
    code,
    severity: WARNINGS.has(code) ? "warning" : "error",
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
  }
}
