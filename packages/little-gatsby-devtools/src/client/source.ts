import type { SourceInfo, Summary } from "../protocol"
import { bytes } from "./format"

export type OfflineSource = Extract<SourceInfo, { mode: "offline" }>

/** the summary's source when the store was opened offline (from disk, read-only), else null */
export function offlineSource(summary: Summary | undefined): OfflineSource | null {
  const source = summary?.source
  return source?.mode === "offline" ? source : null
}

/** the store badge's title */
export function storeTitle(source: OfflineSource | null): string {
  if (!source) return "the datastore of this develop process"
  return source.archive === null
    ? `the store saved at ${source.location}`
    : `the store saved in ${source.archive} (read from a temporary copy at ${source.location})`
}

/** the Offline note's lines after the first, each when it applies */
export function offlineLines(source: OfflineSource): string[] {
  const lines: string[] = []
  if (source.archive !== null)
    lines.push(
      source.archive === source.input
        ? `Read from a temporary copy: ${source.location}`
        : `Extracted from ${source.archive} to a temporary copy: ${source.location}`,
    )
  if (source.unpersistedBytes !== null && source.unpersistedBytes > 0)
    lines.push(
      `${bytes(source.unpersistedBytes)} past the persisted length: a run wrote without persisting (crashed or still running); they are not shown.`,
    )
  if (source.buildPersisted === false) lines.push("The last build did not finish persisting.")
  lines.push(...source.notes)
  return lines
}
