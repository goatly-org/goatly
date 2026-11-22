import type { SourceInfo, Summary } from "../protocol"

export type OfflineSource = Extract<SourceInfo, { mode: "offline" }>

/** the summary's source when the store was opened offline (from disk, read-only), else null */
export function offlineSource(summary: Summary | undefined): OfflineSource | null {
  return summary?.source.mode === "offline" ? summary.source : null
}
