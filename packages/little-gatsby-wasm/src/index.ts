/**
 * little-gatsby-wasm: lg-data.wasm, the Rust side of little-gatsby's page queries, and its
 * loader. See README.md.
 */
export {
  CallRefused,
  REASONS,
  attachData,
  createDataHost,
  segmentIndexOf,
  loadDataModule,
  makePread,
  wasmFile,
  wasmSupported,
  type AttachedData,
  type BatchPage,
  type BatchResult,
  type BuildResult,
  type BuildStats,
  type CallGate,
  type DataHost,
  type DataSegment,
  type DataWorkerData,
  type OpenSegment,
  type StoreType,
} from "./runtime"
export {
  projectionOf,
  type Arg,
  type ConnectionSel,
  type Filter,
  type Op,
  type PlanIR,
  type Sel,
  type Shape,
} from "./plan"
