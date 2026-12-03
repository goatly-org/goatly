/**
 * @goatly/wasm: goatly-engine.wasm, goatly's GraphQL engine in Rust, and its loader. See
 * README.md.
 */
export {
  Engine,
  EngineDoc,
  createEngineMemory,
  engineModule,
  wasmFile,
  type EngineHost,
  type ExecError,
  type ExecResult,
  type Path,
  type QueryResult,
  type ViewRequest,
  type Views,
} from "./engine"
export { Reader, Writer } from "./gv"
