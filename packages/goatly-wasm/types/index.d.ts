// The types of @goatly/wasm (src/index.ts; test/types.ts checks that they match).

/** dist/goatly-engine.wasm */
export const wasmFile: string

/** the compiled module (once per thread; GOATLY_ENGINE_FILE loads another file) */
export function engineModule(file?: string): WebAssembly.Module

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
  /**
   * a field's resolver (may return a promise, may throw) with the field's coerced arguments
   * (undefined: the field has no arguments; a new object per call)
   */
  resolve(exec: number, group: number, source: unknown, path: Path, args: unknown): unknown
  /** `source[fieldName]` of a JS value (graphql-js' default resolver: a function is called) */
  get(exec: number, group: number, source: unknown, path: Path, args: unknown): unknown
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
  /**
   * the fields of a response key: a group the engine refers to by id (`nodes`: the ids of the
   * field nodes in the document's AST, `EngineDoc.ast`)
   */
  registerGroup(
    doc: number,
    group: number,
    parentType: number,
    field: number,
    nodes: number[],
  ): void
  /** a scalar's parseValue (`type`: its index in the schema IR; throws its error) */
  parseValue(type: number, value: unknown): unknown
  /** a scalar's parseLiteral of a value node (graphql-js' form; throws its error) */
  parseLiteral(type: number, node: unknown, variables: unknown): unknown
  /** a value only JS holds (a default value or enum value of the schema IR, `jsValues`) */
  jsValue(index: number): unknown
  /** graphql-js' inspect of a value (in messages), at a depth (inside `depth` objects) */
  inspect(value: unknown, depth: number): string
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

/** an error of the front end: its message and its nodes (ids in the document's AST) */
export interface EngineError {
  message: string
  nodes: number[]
}

export interface ExecError {
  /**
   * the message (engine errors), what was thrown (JS), or an error with its own nodes (an
   * argument that isn't valid)
   */
  error: unknown
  path: Array<string | number>
  group: number
}

export interface ExecResult {
  /** the variables weren't valid: their errors, and nothing ran */
  variableErrors?: EngineError[]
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

/** graphql-js' Source of a document: what GraphQLError and printError read */
export interface AstSource {
  body: string
  name: string
  locationOffset: { line: number; column: number }
}

export function astSource(body: string): AstSource

/** graphql-js' Location of a node of a document the engine parsed */
export class AstLocation {
  readonly start: number
  readonly end: number
  readonly source: AstSource
  constructor(start: number, end: number, source: AstSource)
  toJSON(): { start: number; end: number }
}

/** a document's AST in graphql-js' form, and its nodes by id */
export interface DocAst {
  document: any
  nodes: any[]
}

/** a document the engine parsed and validated, executable when it has one query operation */
export class EngineDoc {
  id: number
  generation: number
  readonly source: string
  /** the operation's variables */
  readonly variables: string[]
  constructor(
    source: string,
    variables: string[],
    astBytes: Uint8Array | undefined,
    engine: { decode(r: Reader): unknown },
  )
  /** the AST in graphql-js' form (decoded on first use) */
  get ast(): DocAst
}

/** what `prepare` found */
export type Prepared =
  | { kind: "syntax"; message: string; position: number; source: AstSource }
  | { kind: "invalid"; errors: EngineError[]; ast: DocAst }
  | {
      kind: "valid"
      /** the executable document (`register`, one query operation) */
      doc: EngineDoc | undefined
      /** the number of operations */
      operations: number
      /** the type of the only operation */
      operation: string | undefined
      sitePages: boolean
      ast: () => DocAst
    }

/** a definition of a document (query extraction) */
export interface DefinitionSummary {
  kind: "operation" | "fragment" | "other"
  name: string | undefined
  operation: string | undefined
  printed: string
  spreads: string[]
}

export class Engine {
  readonly host: EngineHost
  constructor(host: EngineHost)
  /** a value as data (nodes, filters, IRs) */
  encodeData(w: Writer, v: unknown, depth?: number): void
  /** a value from the engine */
  decode(r: Reader, plain?: boolean): unknown
  /** sets the schema IR (documents of an earlier schema are dropped) */
  setSchema(ir: unknown): void
  dropDoc(doc: EngineDoc): void
  /**
   * parses a document and, with `validate`, validates it against the schema; with `register` a
   * document with one query operation is made executable; `sitePages` finds whether it selects
   * SitePage nodes
   */
  prepare(
    source: string,
    options?: { validate?: boolean; register?: boolean; sitePages?: boolean },
  ): Prepared
  /** the definitions of a document, or its syntax error (query extraction) */
  summary(
    source: string,
  ): DefinitionSummary[] | { kind: "syntax"; message: string; position: number }
  /** graphql-js' printSchema of the schema */
  printSchema(): string
  /** an id for the next execution (callbacks of `execute` get it before it returns) */
  reserveExec(): number
  /** executes a document (`strict`: every field with a resolver calls it in JS) */
  execute(
    doc: EngineDoc,
    options: {
      json: boolean
      plainObjects?: boolean
      exec?: number
      strict?: boolean
      /** the operation's variables (the others are not read) */
      variables?: Record<string, unknown>
      /** called with the coerced variables before anything runs (`info.variableValues`) */
      onVariables?: (variables: Record<string, unknown>) => void
    },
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
  /** bytes the engine allocated, and its memory's size */
  memory(): { allocated: number; memory: number }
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
