// Programmatic API
export { build, type BuildOptions, type BuildResult } from "./build/index"
export { develop, type DevelopOptions } from "./develop/index"
export { serve } from "./serve"
export { bootstrap } from "./bootstrap"
export {
  LogFileDataStore,
  logFileDataStore,
  type DataStore,
  type LogFileDataStoreOptions,
  type LogFileInspection,
  type LogFileRecordInfo,
  type LogFileSegmentInfo,
} from "./datastore"
export type { LittleGatsbyVitePluginApi } from "./vite/plugin"
export { reporter } from "./reporter"
export { createContentDigest } from "./utils/content-digest"
export { createNodeId } from "./utils/create-node-id"
export type { NormalizedConfig as LittleGatsbyConfig, Node, Page, FlattenedPlugin } from "./types"

/** Identity helper giving type inference for gatsby-config.ts */
export function defineConfig<T>(config: T): T {
  return config
}
