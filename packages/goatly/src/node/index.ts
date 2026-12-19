// Programmatic API
export { build, type BuildOptions, type BuildResult } from "./build/index"
export { develop, type DevelopOptions, type DevServer, type EmbeddedOptions } from "./develop/index"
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
export type { GoatlyVitePluginApi } from "./vite/plugin"
/** for a server that hosts goatly (experimental, see node/host.ts) */
export * as host from "./host"
export { reporter } from "./reporter"
export { createContentDigest } from "./utils/content-digest"
export { createNodeId } from "./utils/create-node-id"
export type { NormalizedConfig as GoatlyConfig, Node, Page, FlattenedPlugin } from "./types"

/** Identity helper giving type inference for gatsby-config.ts */
export function defineConfig<T>(config: T): T {
  return config
}
