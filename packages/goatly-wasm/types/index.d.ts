// The types of @goatly/wasm (src/index.ts; test/types.ts checks that they match).

/** dist/goatly-engine.wasm */
export const wasmFile: string

/** the compiled module (once per thread; GOATLY_ENGINE_FILE loads another file) */
export function engineModule(file?: string): WebAssembly.Module

/**
 * A memory for engines: shared, so engines of several threads can run on one
 * (`new Engine(host, { memory })`), each with a stack, TLS block and heap of its own.
 */
export function createEngineMemory(): WebAssembly.Memory

/**
 * Sharing nodes with the engines of other threads: those of one `epoch` read the same data (all
 * nodes of the types with a change tick up to `baseline`, as `EngineHost.typeStamp` answers, are
 * the epoch's).
 */
export interface SharedNodes {
  epoch: number
  baseline: number
}

/**
 * Marks the thread slot of an engine whose thread ended without `dispose()` (a terminated worker:
 * `slot` is its engine's `threadSlot`): its memory goes to the next engine started on `memory`.
 */
export function markThreadGone(memory: WebAssembly.Memory, slot: number): void

/** graphql-js' Path */
export interface Path {
  readonly prev: Path | undefined
  readonly key: string | number
  readonly typename: string | undefined
}

/** what the engine asks of goatly */
export interface EngineHost {
  /** goatly's global node change tick: unchanged, nothing loaded is stale */
  tick(): number
  /** a node by id (sources and results refer to nodes by id) */
  node(id: string): object | undefined
  /** a field's resolver (may return a promise, may throw) */
  resolve(exec: number, group: number, source: unknown, path: Path): unknown
  /** `source[fieldName]` of a JS value (graphql-js' default resolver: a function is called) */
  get(exec: number, group: number, source: unknown, path: Path): unknown
  /** a leaf type's serialize (throws its error) */
  serialize(exec: number, type: number, value: unknown): unknown
  /** an abstract type's runtime type: its index in the schema IR (throws graphql-js' error) */
  resolveType(exec: number, group: number, type: number, value: unknown, path: Path): number
  /** an object type's isTypeOf (throws graphql-js' error when false) */
  isTypeOf(exec: number, group: number, type: number, value: unknown, path: Path): boolean
  /** all nodes of a type, and the type's change tick before they were read */
  loadType(type: string): { stamp: number; nodes: Iterable<object> }
  /** a node by id and its type's change tick */
  loadNode(id: string): { stamp: number; node: object | undefined }
  /**
   * The nodes of a type as the datastore encodes them (`[id, bytes]`, msgpackr with
   * `nodeStructures`): the engine decodes them itself. Undefined: the datastore has no encoded
   * nodes (`loadType` then).
   */
  loadRawType?(type: string): { stamp: number; records: Iterable<[string, Uint8Array]> } | undefined
  /** a node as the datastore encodes it (`bytes` undefined: no such node); undefined: `loadNode` */
  loadRawNode?(id: string): { stamp: number; bytes: Uint8Array | undefined } | undefined
  /** the datastore's shared record structures (a new array when they change) */
  nodeStructures?(): readonly unknown[] | undefined
  /** a type's change tick */
  typeStamp(type: string): number
  /** the `regex` / `glob` filters */
  regex(pattern: unknown, value: string): boolean
  glob(pattern: unknown, value: string): boolean
  /** the fields of a response key: a group the engine refers to by id */
  registerGroup(
    doc: number,
    group: number,
    parentType: number,
    field: number,
    nodes: number[],
  ): void
  /**
   * the arguments of a group's field in an execution, and whether they are the same in every
   * execution of the document (no variables)
   */
  args(exec: number, group: number): { args: unknown; fixed: boolean }
  /** whether a selection with variable @skip / @include is included in an execution */
  cond(exec: number, index: number): boolean
  /** filter and sort values of nodes by resolvers ("views") */
  materialize(request: ViewRequest): Promise<Views>
  /** a read of SitePage nodes (node types, or an id), before it: the global tick after it */
  reading(what: string | string[]): number
  /**
   * `@dateformat`'s compiled English program of a format string in a locale (strings and
   * `{ t: token }` getters), null where dayjs formats it
   */
  dateProgram(format: string, locale: unknown): Array<string | { t: string }> | null
}

export interface ViewRequest {
  type: string
  types: string[]
  filter: unknown
  sort: unknown
}

export interface Views {
  tick: number
  ids: string[]
  views: unknown[]
  nodes: string[]
  connections: string[]
}

export interface ExecError {
  /** the message (engine errors) or what was thrown (JS) */
  error: unknown
  path: Array<string | number>
  group: number
}

export interface ExecResult {
  /** JSON text (`json`) or the data object */
  data: unknown
  errors: ExecError[]
  /** node ids and node types the query read */
  nodes: string[]
  connections: string[]
}

export interface QueryResult {
  ids: string[]
  nodes: string[]
  connections: string[]
}

/** a document registered with the engine (re-registered after a new instance) */
export class EngineDoc {
  id: number
  generation: number
  readonly ir: unknown
  constructor(ir: unknown)
}

export class Engine {
  readonly host: EngineHost
  /** the memory it runs on (shared, maybe with engines of other threads) */
  readonly memory: WebAssembly.Memory
  /**
   * `memory`: one to share with engines of other threads (`createEngineMemory()`). `shared`: the
   * engine reads all nodes of a type from the memory's shared node store, loaded once for all
   * engines on it of the same epoch – only in threads that may block (an engine waits while
   * another one loads a type).
   */
  constructor(host: EngineHost, options?: { memory?: WebAssembly.Memory; shared?: SharedNodes })
  /** the address of its thread slot's state in `memory` (for `markThreadGone`; 0: none) */
  readonly threadSlot: number
  /** the engine is not used any more: its heap goes to the next engine started on its memory */
  dispose(): void
  /** a value as data (nodes, filters, IRs) */
  encodeData(w: Writer, v: unknown, depth?: number): void
  /** a value from the engine */
  decode(r: Reader, plain?: boolean): unknown
  /** sets the schema IR (documents of an earlier schema are dropped) */
  setSchema(ir: unknown): void
  dropDoc(doc: EngineDoc): void
  /** an id for the next execution (callbacks of `execute` get it before it returns) */
  reserveExec(): number
  /** executes a document (`strict`: every field with a resolver calls it in JS) */
  execute(
    doc: EngineDoc,
    options: { json: boolean; plainObjects?: boolean; exec?: number; strict?: boolean },
  ): Promise<ExecResult>
  /** a node query (`nodeModel.findAll/findOne`): node ids and the dependencies it read */
  query(q: {
    type: string
    types: string[]
    filter: unknown
    sort: unknown
    firstOnly: boolean
  }): Promise<QueryResult>
  /** drops the nodes and caches (another datastore) */
  reset(): void
  /**
   * Bytes the engine allocated, and its memory: all of it on a memory of its own, its heap's part
   * on one shared with engines of other threads (`shared`: the shared node store's tables, for all
   * of them; `free`: pages of freed tables, which the next tables and the engines' heaps take
   * before the memory grows).
   */
  usage(): { allocated: number; memory: number; shared: number; free: number }
  nodeCount(): number
  /** whether a call into JS is in progress (the host must not call the engine then) */
  get busy(): boolean
}

/** a growable GV output buffer */
export class Writer {
  buf: Uint8Array
  view: DataView
  pos: number
  reset(): void
  ensure(n: number): void
  bytes(): Uint8Array
  tag(t: number): void
  u32(v: number): void
  num(v: number): void
  date(t: number): void
  str(s: string): void
  list(n: number): void
  obj(n: number): void
  bool(v: boolean): void
  bigint(v: bigint): void
}

/** a cursor over GV bytes */
export class Reader {
  buf: Uint8Array
  view: DataView
  pos: number
  constructor(buf: Uint8Array)
  get done(): boolean
  u8(): number
  u32(): number
  f64(): number
  rawString(): string
  string(): string
}
