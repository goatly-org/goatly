/**
 * The loader of goatly-engine.wasm: instantiates the module, encodes and decodes GV, answers the
 * module's calls into JS through an `EngineHost` (goatly implements it) and drives executions:
 * a resolver's promise suspends its field until it settles, a query blocked on views waits for
 * the host to materialize them.
 *
 * The module never calls JS while JS is inside the module's export … except through host_call,
 * and the host must not call the engine from there: everything the host does in a callback is
 * synchronous and engine-free (it reads datastore nodes, runs resolvers). Engine methods called
 * from inside a callback throw.
 */
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import {
  BIGINT,
  COLD,
  RAW,
  STRUCTS,
  DATE,
  decodeString,
  ERROR,
  F64,
  FALSE,
  HANDLE,
  I32,
  JSON_TEXT,
  LIST,
  NODE,
  NULL,
  OBJ,
  OMIT,
  PROMISE,
  Reader,
  STR,
  SUB,
  TRUE,
  UNDEF,
  Writer,
} from "./gv"

/** dist/goatly-engine.wasm */
export const wasmFile: string = fileURLToPath(new URL("./goatly-engine.wasm", import.meta.url))

/** the module's calls (crate/src/host.rs) */
const enum Op {
  Resolve = 1,
  Get = 2,
  Serialize = 3,
  ResolveType = 4,
  IsTypeOf = 5,
  LoadType = 6,
  LoadNode = 7,
  TypeStamp = 8,
  Regex = 9,
  Glob = 10,
  RegisterGroup = 12,
  Items = 15,
  Reading = 16,
  Next = 17,
  DateProgram = 18,
  Panic = 19,
  ParseValue = 20,
  ParseLiteral = 21,
  JsValue = 22,
  Inspect = 23,
}

/** graphql-js' Path */
export interface Path {
  readonly prev: Path | undefined
  readonly key: string | number
  readonly typename: string | undefined
}

/** what the engine asks of goatly */
export interface EngineHost {
  /** goatly's global node change tick (`getTypeTick()`): unchanged, nothing loaded is stale */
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

interface Exports {
  memory: WebAssembly.Memory
  goatly_init(): void
  goatly_alloc(n: number): number
  goatly_free(p: number, n: number): void
  goatly_out_ptr(): number
  goatly_out_len(): number
  goatly_set_schema(p: number, n: number): number
  goatly_prepare(p: number, n: number, flags: number): number
  goatly_summary(p: number, n: number): number
  goatly_print_schema(): number
  goatly_drop_doc(id: number): void
  goatly_exec_create(id: number, doc: number, flags: number, p: number, n: number): number
  goatly_exec_start(tick: number, id: number): number
  goatly_exec_pending(id: number): number
  goatly_exec_resume(
    tick: number,
    id: number,
    promise: number,
    ok: number,
    p: number,
    n: number,
  ): number
  goatly_exec_retry(tick: number, id: number, req: number): number
  goatly_exec_finish(id: number): number
  goatly_exec_drop(id: number): void
  goatly_views_put(req: number, p: number, n: number): void
  goatly_views_share(req: number): void
  goatly_query(tick: number, p: number, n: number): number
  goatly_reset(): void
  goatly_released(): number
  goatly_memory(): number
  goatly_node_count(): number
}

let compiled: WebAssembly.Module | undefined
/** instance and schema generations, unique across engines (documents are registered per one) */
let generations = 0

/** the compiled module (once per thread) */
export function engineModule(file: string = process.env.GOATLY_ENGINE_FILE || wasmFile) {
  if (!compiled) {
    let bytes: Buffer
    try {
      bytes = fs.readFileSync(file)
    } catch (e) {
      throw new Error(
        `goatly: the GraphQL engine (${file}) is missing. Build @goatly/wasm with Rust (pnpm build) or reinstall goatly.`,
        { cause: e },
      )
    }
    compiled = new WebAssembly.Module(bytes)
  }
  return compiled
}

/**
 * graphql-js' Location of a node of a document the engine parsed: the node's start and end
 * (UTF-16 offsets) in its source (GraphQLError reads `source` and `start` for its locations)
 */
export class AstLocation {
  constructor(
    readonly start: number,
    readonly end: number,
    readonly source: AstSource,
  ) {}
  toJSON(): { start: number; end: number } {
    return { start: this.start, end: this.end }
  }
}

/** graphql-js' Source of a document: what GraphQLError and printError read */
export interface AstSource {
  body: string
  name: string
  locationOffset: { line: number; column: number }
}

export function astSource(body: string): AstSource {
  return { body, name: "GraphQL request", locationOffset: { line: 1, column: 1 } }
}

/** a document's AST in graphql-js' form, and its nodes by id */
export interface DocAst {
  document: any
  nodes: any[]
}

/** an AST the engine wrote (graphql-js' form, `loc` as `[id, start, end]`), decoded */
function astOf(
  bytes: Uint8Array,
  source: AstSource,
  engine: { decode(r: Reader): unknown },
): DocAst {
  const document = engine.decode(new Reader(bytes))
  const nodes: any[] = []
  const walk = (v: any) => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x)
      return
    }
    if (v === null || typeof v !== "object") return
    for (const k in v) {
      const x = v[k]
      if (k === "loc" && Array.isArray(x)) {
        nodes[x[0]] = v
        v.loc = new AstLocation(x[1], x[2], source)
      } else if (x !== null && typeof x === "object") walk(x)
    }
  }
  walk(document)
  return { document, nodes }
}

/**
 * A document the engine parsed and validated: executable (registered with the engine, again
 * after a new instance) when it has one query operation.
 */
export class EngineDoc {
  /** id per instance generation */
  id = 0
  generation = -1
  readonly #lazy: {
    ast?: DocAst
    bytes: Uint8Array | undefined
    engine: { decode(r: Reader): unknown }
  }
  constructor(
    readonly source: string,
    /** the operation's variables */
    readonly variables: string[],
    astBytes: Uint8Array | undefined,
    engine: { decode(r: Reader): unknown },
  ) {
    this.#lazy = { bytes: astBytes, engine }
  }
  /** the AST in graphql-js' form (decoded on first use) */
  get ast(): DocAst {
    const l = this.#lazy
    if (!l.ast) {
      l.ast = astOf(l.bytes!, astSource(this.source), l.engine)
      l.bytes = undefined
    }
    return l.ast
  }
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

interface ExecState {
  json: boolean
  plainObjects: boolean
  resolve(r: ExecResult): void
  reject(e: unknown): void
  done: boolean
  /** promises and requests not settled yet */
  waiting: number
}

const CHUNK_NODES = 2000
/** a chunk of a type load stops after this many bytes (large nodes: fewer per chunk) */
const CHUNK_BYTES = 4 << 20
/** fields of nodes of a type load larger than this (encoded) are left out (`encodeNode`) */
const COLD_BYTES = 1024

/** GOATLY_ENGINE_TRACE=1: calls into JS and their answers' bytes by op, printed at exit */
const trace: Record<number, [number, number]> | undefined = process.env.GOATLY_ENGINE_TRACE
  ? {}
  : undefined
if (trace)
  process.on("exit", () => process.stderr.write(`engine calls: ${JSON.stringify(trace)}\n`))
const PATH_SEGMENT_TYPES = 2

export class Engine {
  private x!: Exports
  private generation = 0
  private broken = false
  /** the message of a panic, until the trap that follows it */
  private panicMessage: string | undefined
  /** handle id → JS value */
  private handles = new Map<number, unknown>()
  private nextHandle = 1
  private response = new Writer()
  private input = new Writer()
  private inCall = false
  private schemaBytes: Uint8Array | undefined
  private execs = new Map<number, ExecState>()
  private nextExec = 1
  private loading: { type: string; iter: Iterator<object>; stamp: number; raw: boolean } | undefined
  /** the datastore structures the engine has (raw records are decoded with them) */
  private sentStructures: readonly unknown[] | undefined
  /** views the engine has (requests that share them are answered by the first put) */
  private putViewsOf = new WeakMap<Views, number>()

  constructor(readonly host: EngineHost) {
    this.instantiate()
  }

  private instantiate() {
    const imports = {
      goatly: {
        host_call: (op: number, ptr: number, len: number) => this.hostCall(op, ptr, len),
        host_read: (dst: number) => {
          const out = this.response.bytes()
          new Uint8Array(this.x.memory.buffer, dst, out.length).set(out)
        },
      },
    }
    const instance = new WebAssembly.Instance(engineModule(), imports)
    this.x = instance.exports as unknown as Exports
    this.panicMessage = undefined
    this.x.goatly_init()
    this.generation = ++generations
    this.broken = false
    this.handles.clear()
    this.sentStructures = undefined
    // (executions of the old instance can't continue)
    for (const st of this.execs.values())
      if (!st.done) {
        st.done = true
        st.reject(new Error("goatly engine: the engine was restarted"))
      }
    this.execs.clear()
    if (this.schemaBytes) this.withInput(this.schemaBytes, (p, n) => this.x.goatly_set_schema(p, n))
  }

  /** the instance trapped (a bug): a new one is created on the next call */
  /**
   * The module trapped (it is restarted with the next call). A panic sent its message first; a
   * trap without one is an allocation the memory couldn't grow for (4 GB) or a bug.
   */
  private trap(e: WebAssembly.RuntimeError): never {
    this.broken = true
    const why = this.panicMessage ?? "out of memory, or a bug in the engine"
    this.panicMessage = undefined
    throw new Error(`goatly engine: the GraphQL engine failed (${e.message}): ${why}`, { cause: e })
  }

  private ensure() {
    if (this.inCall)
      throw new Error("goatly engine: called from inside a resolver call (a re-entrant call)")
    if (this.broken) this.instantiate()
  }

  private out(): Uint8Array {
    return new Uint8Array(this.x.memory.buffer, this.x.goatly_out_ptr(), this.x.goatly_out_len())
  }

  /** the engine's error message (in its output) */
  private errorText(): string {
    const out = this.out()
    return decodeString(out, 0, out.length)
  }

  /** an error a resolver, a host call or a promise gave: kept as a handle */
  private writeError(w: Writer, e: unknown) {
    w.tag(ERROR)
    w.u32(this.handle(e))
  }

  /** runs `f` with `bytes` in the engine's memory */
  private withInput<T>(bytes: Uint8Array, f: (p: number, n: number) => T): T {
    const n = bytes.length
    const p = this.x.goatly_alloc(n)
    new Uint8Array(this.x.memory.buffer, p, n).set(bytes)
    try {
      return f(p, n)
    } finally {
      this.x.goatly_free(p, n)
    }
  }

  /** a top-level call: guarded, and the handles it released are dropped after it */
  private call<T>(f: () => T): T {
    this.ensure()
    let result: T
    try {
      result = f()
    } catch (e) {
      if (e instanceof WebAssembly.RuntimeError) this.trap(e)
      throw e
    }
    if (this.x.goatly_released() > 0) {
      const out = this.out()
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
      for (let i = 0; i < out.length; i += 4) this.handles.delete(view.getUint32(i, true))
    }
    return result
  }

  // ---- encoding ------------------------------------------------------------------------------

  private handle(value: unknown): number {
    const id = this.nextHandle++
    if (this.nextHandle > 0xfffffff0) this.nextHandle = 1
    this.handles.set(id, value)
    return id
  }

  /** a value as data (nodes, filters, IRs): plain objects and arrays deeply, others by handle */
  encodeData(w: Writer, v: unknown, depth = 0): void {
    switch (typeof v) {
      case "undefined":
        w.tag(UNDEF)
        return
      case "boolean":
        w.tag(v ? TRUE : FALSE)
        return
      case "number":
        w.num(v)
        return
      case "string":
        w.str(v)
        return
      case "bigint":
        w.bigint(v)
        return
      case "object":
        if (v === null) {
          w.tag(NULL)
          return
        }
        if (depth > 1000) break
        if (Array.isArray(v)) {
          w.list(v.length)
          for (let i = 0; i < v.length; i++) this.encodeData(w, v[i], depth + 1)
          return
        }
        if (v instanceof Date) {
          w.date(v.getTime())
          return
        }
        {
          const proto = Object.getPrototypeOf(v)
          if (proto !== Object.prototype && proto !== null) break
          const keys = Object.keys(v)
          w.obj(keys.length)
          for (const k of keys) {
            w.str(k)
            this.encodeData(w, (v as any)[k], depth + 1)
          }
          return
        }
    }
    w.tag(HANDLE)
    w.u32(this.handle(v))
  }

  /** a node's encoded record (and the datastore's structures first, when they changed) */
  private writeRaw(w: Writer, id: string, bytes: Uint8Array) {
    const structures = this.host.nodeStructures?.()
    if (structures && structures !== this.sentStructures) {
      w.tag(STRUCTS)
      this.encodeData(w, structures)
      this.sentStructures = structures
    }
    w.tag(RAW)
    w.str(id)
    w.u32(bytes.length)
    w.raw(bytes)
  }

  /**
   * A node of a type load: slim – a top-level field that takes more than COLD_BYTES (a body, rich
   * text) is left out; the engine loads the whole node when it reads one.
   */
  private encodeNode(w: Writer, node: object) {
    const proto = Object.getPrototypeOf(node)
    if (proto !== Object.prototype && proto !== null) return this.encodeData(w, node)
    const keys = Object.keys(node)
    w.obj(keys.length)
    for (const k of keys) {
      w.str(k)
      const at = w.pos
      this.encodeData(w, (node as any)[k], 1)
      if (w.pos - at > COLD_BYTES && k !== "id" && k !== "internal") {
        w.pos = at
        w.tag(COLD)
      }
    }
  }

  /** what a resolver returned: primitives, arrays shallowly, promises and errors marked */
  private encodeAnswer(w: Writer, exec: number, v: unknown, item = false): void {
    switch (typeof v) {
      case "undefined":
        w.tag(UNDEF)
        return
      case "boolean":
        w.tag(v ? TRUE : FALSE)
        return
      case "number":
        w.num(v)
        return
      case "string":
        w.str(v)
        return
      case "bigint":
        w.bigint(v)
        return
      case "object":
      case "function":
        if (v === null) {
          w.tag(NULL)
          return
        }
        if (typeof (v as any).then === "function") {
          w.tag(PROMISE)
          w.u32(this.watch(exec, v as PromiseLike<unknown>))
          return
        }
        if (v instanceof Error) {
          this.writeError(w, v)
          return
        }
        if (!item && Array.isArray(v)) {
          w.list(v.length)
          for (let i = 0; i < v.length; i++) this.encodeAnswer(w, exec, v[i], true)
          return
        }
        if (v instanceof Date) {
          w.date(v.getTime())
          return
        }
        break
    }
    w.tag(HANDLE)
    w.u32(this.handle(v))
  }

  /** a promise of an execution: resumes its slot when it settles */
  private watch(exec: number, p: PromiseLike<unknown>): number {
    const id = this.handle(undefined)
    this.handles.delete(id)
    const st = this.execs.get(exec)
    if (st) st.waiting++
    // (a native promise as it is, any other thenable deferred: one that calls back at once would
    // resume the execution from inside this call)
    Promise.resolve(p).then(
      (v) => this.resume(exec, id, true, v),
      (e) => this.resume(exec, id, false, e),
    )
    return id
  }

  // ---- decoding ------------------------------------------------------------------------------

  /** a value from the engine (`plain`: result objects with Object.prototype) */
  decode(r: Reader, plain = true): unknown {
    const t = r.u8()
    switch (t) {
      case UNDEF:
      case OMIT:
        return undefined
      case NULL:
        return null
      case FALSE:
        return false
      case TRUE:
        return true
      case F64:
        return r.f64()
      case I32:
        return r.i32()
      case STR:
        return r.rawString()
      case LIST: {
        const n = r.u32()
        const out: unknown[] = []
        for (let i = 0; i < n; i++) out.push(this.decode(r, plain))
        return out
      }
      case OBJ: {
        const n = r.u32()
        const out: Record<string, unknown> = plain ? {} : Object.create(null)
        for (let i = 0; i < n; i++) {
          const k = r.string()
          out[k] = this.decode(r, plain)
        }
        return out
      }
      case DATE:
        return new Date(r.f64())
      case BIGINT:
        return BigInt(r.rawString())
      case HANDLE:
      case ERROR:
        return this.handles.get(r.u32())
      case NODE:
        return this.host.node(r.string()) ?? null
      case SUB: {
        let v: any = this.host.node(r.string())
        const n = r.u32()
        for (let i = 0; i < n; i++) {
          const k = this.decode(r)
          v = v == null ? undefined : v[k as any]
        }
        return v
      }
      case JSON_TEXT:
        return JSON.parse(r.rawString())
      default:
        throw new Error(`goatly engine: bad value tag ${t}`)
    }
  }

  private path(r: Reader): Path {
    if (r.u8() !== LIST) throw new Error("goatly engine: bad path")
    const n = r.u32() / PATH_SEGMENT_TYPES
    let path: Path | undefined
    for (let i = 0; i < n; i++) {
      const key = this.decode(r) as string | number
      const typename = this.decode(r) as string | undefined
      path = { prev: path, key, typename }
    }
    return path!
  }

  private num(r: Reader): number {
    return this.decode(r) as number
  }

  // ---- calls from the module -----------------------------------------------------------------

  private hostCall(op: number, ptr: number, len: number): number {
    const w = this.response
    w.reset()
    const r = new Reader(new Uint8Array(this.x.memory.buffer, ptr, len))
    const was = this.inCall
    this.inCall = true
    try {
      this.answer(op, r, w)
    } catch (e) {
      // (a host bug must not unwind through the module: the call answers with the error)
      w.reset()
      this.writeError(w, e)
    } finally {
      this.inCall = was
    }
    if (trace) {
      const t = (trace[op] ??= [0, 0])
      t[0]++
      t[1] += w.pos
    }
    return w.pos
  }

  private answer(op: Op, r: Reader, w: Writer) {
    const host = this.host
    switch (op) {
      case Op.Resolve:
      case Op.Get: {
        const exec = this.num(r)
        const group = this.num(r)
        const source = this.decode(r)
        const path = this.path(r)
        const args = this.decode(r)
        let v: unknown
        try {
          v =
            op === Op.Resolve
              ? host.resolve(exec, group, source, path, args)
              : host.get(exec, group, source, path, args)
        } catch (e) {
          this.writeError(w, e)
          return
        }
        this.encodeAnswer(w, exec, v)
        return
      }
      case Op.Serialize: {
        const exec = this.num(r)
        const type = this.num(r)
        const value = this.decode(r)
        let v: unknown
        try {
          v = host.serialize(exec, type, value)
        } catch (e) {
          this.writeError(w, e)
          return
        }
        if (this.execs.get(exec)?.json) {
          const text = JSON.stringify(v)
          if (text === undefined) w.tag(OMIT)
          else {
            w.str(text, JSON_TEXT)
          }
        } else {
          w.tag(HANDLE)
          w.u32(this.handle(v))
        }
        return
      }
      case Op.ResolveType:
      case Op.IsTypeOf: {
        const exec = this.num(r)
        const group = this.num(r)
        const type = this.num(r)
        const value = this.decode(r)
        const path = this.path(r)
        try {
          if (op === Op.ResolveType) w.num(host.resolveType(exec, group, type, value, path))
          else w.bool(host.isTypeOf(exec, group, type, value, path))
        } catch (e) {
          this.writeError(w, e)
        }
        return
      }
      case Op.LoadType: {
        const type = this.decode(r) as string
        const chunk = this.num(r)
        if (chunk === 0 || this.loading?.type !== type) {
          const raw = host.loadRawType?.(type)
          if (raw) {
            const iter = raw.records[Symbol.iterator]()
            this.loading = { type, iter: iter as Iterator<any>, stamp: raw.stamp, raw: true }
          } else {
            const { stamp, nodes } = host.loadType(type)
            this.loading = { type, iter: nodes[Symbol.iterator](), stamp, raw: false }
          }
        }
        const loading = this.loading!
        w.num(loading.stamp)
        const flag = w.pos
        w.tag(TRUE)
        let n = 0
        for (;;) {
          const next = loading.iter.next()
          if (next.done) {
            this.loading = undefined
            return
          }
          if (loading.raw) {
            const [id, bytes] = next.value as [string, Uint8Array]
            this.writeRaw(w, id, bytes)
          } else this.encodeNode(w, next.value)
          if (++n >= CHUNK_NODES || w.pos >= CHUNK_BYTES) break
        }
        w.buf[flag] = FALSE
        return
      }
      case Op.LoadNode: {
        const id = this.decode(r) as string
        const slim = this.decode(r) === true
        const raw = this.decode(r) === true && host.loadRawNode?.(id)
        if (raw) {
          w.num(raw.stamp)
          if (raw.bytes) this.writeRaw(w, id, raw.bytes)
          else w.tag(NULL)
          return
        }
        const { stamp, node } = host.loadNode(id)
        w.num(stamp)
        if (node && slim) this.encodeNode(w, node)
        else this.encodeData(w, node ?? null)
        return
      }
      case Op.TypeStamp:
        w.num(host.typeStamp(this.decode(r) as string))
        return
      case Op.Regex:
      case Op.Glob: {
        const pattern = this.decode(r)
        const value = this.decode(r) as string
        w.bool(op === Op.Regex ? host.regex(pattern, value) : host.glob(pattern, value))
        return
      }
      case Op.RegisterGroup: {
        const doc = this.num(r)
        const group = this.num(r)
        const parent = this.num(r)
        const field = this.num(r)
        const nodes = this.decode(r) as number[]
        host.registerGroup(doc, group, parent, field, nodes)
        return
      }
      case Op.ParseValue:
      case Op.ParseLiteral: {
        // ([true, result] or [false, message, isGraphQLError, the error]: crate/src/host.rs)
        const type = this.num(r)
        const value = this.decode(r)
        let v: unknown
        try {
          v =
            op === Op.ParseValue
              ? host.parseValue(type, value)
              : host.parseLiteral(type, value, this.decode(r))
        } catch (e) {
          w.list(4)
          w.tag(FALSE)
          w.str(String((e as any)?.message))
          w.bool(Object.prototype.toString.call(e) === "[object GraphQLError]")
          this.writeError(w, e)
          return
        }
        w.list(2)
        w.tag(TRUE)
        this.encodeData(w, v)
        return
      }
      case Op.JsValue:
        this.encodeAnswer(w, 0, host.jsValue(this.num(r)), true)
        return
      case Op.Inspect:
        {
          const value = this.decode(r)
          const depth = r.done ? 0 : (this.decode(r) as number)
          w.str(host.inspect(value, depth))
        }
        return
      case Op.Items: {
        const v = this.decode(r) as any
        if (v === null || typeof v !== "object" || typeof v[Symbol.iterator] !== "function") {
          w.tag(NULL)
          return
        }
        w.tag(HANDLE)
        w.u32(this.handle(v[Symbol.iterator]()))
        return
      }
      case Op.Next: {
        const exec = this.num(r)
        const iter = this.decode(r) as Iterator<unknown>
        let next: IteratorResult<unknown>
        try {
          next = iter.next()
        } catch (e) {
          this.writeError(w, e)
          return
        }
        w.list(2)
        w.bool(!!next.done)
        if (next.done) w.tag(UNDEF)
        // (exec -1: the items of a variable's value, as data)
        else if (exec === -1) this.encodeData(w, next.value)
        else this.encodeAnswer(w, exec, next.value, true)
        return
      }
      case Op.DateProgram: {
        const format = this.decode(r) as string
        this.encodeData(w, host.dateProgram(format, this.decode(r)))
        return
      }
      case Op.Reading:
        w.num(host.reading(this.decode(r) as string | string[]))
        return
      case Op.Panic:
        this.panicMessage = this.decode(r) as string
        return
      default:
        throw new Error(`goatly engine: unknown call ${op}`)
    }
  }

  // ---- the API -------------------------------------------------------------------------------

  /** sets the schema IR (documents of an earlier schema are dropped) */
  setSchema(ir: unknown) {
    const w = new Writer()
    this.encodeData(w, ir)
    const bytes = w.bytes().slice()
    this.call(() => {
      if (this.withInput(bytes, (p, n) => this.x.goatly_set_schema(p, n)) !== 0)
        throw new Error(`goatly engine: ${this.errorText()}`)
    })
    this.schemaBytes = bytes
    this.generation = ++generations
  }

  /** registers a document again (a new instance or schema): it was valid, it is not validated */
  private register(doc: EngineDoc) {
    if (doc.generation === this.generation) return
    const w = new Writer()
    w.rawStr(doc.source)
    const status = this.withInput(w.bytes(), (p, n) => this.x.goatly_prepare(p, n, 2))
    const r = new Reader(this.out())
    const id = status === 2 ? this.num(r) : 0
    if (!id) throw new Error("goatly engine: a document could not be registered again")
    doc.id = id
    doc.generation = this.generation
  }

  dropDoc(doc: EngineDoc) {
    if (doc.generation !== this.generation || this.inCall || this.broken) return
    this.x.goatly_drop_doc(doc.id)
    doc.generation = -1
  }

  /**
   * Parses a document and, with `validate`, validates it against the schema (graphql-js' parse
   * and validate with goatly's rules); with `register` a document with one query operation is
   * made executable; `sitePages` finds whether it selects SitePage nodes.
   */
  prepare(
    source: string,
    options: { validate?: boolean; register?: boolean; sitePages?: boolean } = {},
  ): Prepared {
    return this.call(() => {
      const flags =
        (options.validate ? 1 : 0) | (options.register ? 2 : 0) | (options.sitePages ? 4 : 0)
      const w = this.input
      w.reset()
      w.rawStr(source)
      const status = this.withInput(w.bytes(), (p, n) => this.x.goatly_prepare(p, n, flags))
      if (status === 3) throw new Error("goatly engine: no schema")
      const r = new Reader(this.out())
      if (status === 0) {
        const message = this.decode(r) as string
        return { kind: "syntax", message, position: this.num(r), source: astSource(source) }
      }
      if (status === 1) {
        const errors = (this.decode(r) as Array<[string, number[]]>).map(([message, nodes]) => ({
          message,
          nodes,
        }))
        const ast = astOf(this.out().slice(r.pos), astSource(source), this)
        return { kind: "invalid", errors, ast }
      }
      const id = this.num(r)
      const operations = this.num(r)
      const operation = this.decode(r) as string | undefined
      const variables = this.decode(r) as string[]
      const sitePages = this.decode(r) === true
      const astBytes = this.out().slice(r.pos)
      const doc = new EngineDoc(source, variables, astBytes, this)
      if (id) {
        doc.id = id
        doc.generation = this.generation
      }
      return {
        kind: "valid",
        doc: id ? doc : undefined,
        operations,
        operation,
        sitePages,
        ast: () => doc.ast,
      }
    })
  }

  /** the definitions of a document, or its syntax error (query extraction) */
  summary(
    source: string,
  ): DefinitionSummary[] | { kind: "syntax"; message: string; position: number } {
    return this.call(() => {
      const w = this.input
      w.reset()
      w.rawStr(source)
      const status = this.withInput(w.bytes(), (p, n) => this.x.goatly_summary(p, n))
      const r = new Reader(this.out())
      if (status === 0) {
        const message = this.decode(r) as string
        return { kind: "syntax" as const, message, position: this.num(r) }
      }
      return (this.decode(r) as Array<[any, any, any, string, string[]]>).map(
        ([kind, name, operation, printed, spreads]) => ({
          kind,
          name,
          operation,
          printed,
          spreads,
        }),
      )
    })
  }

  /** graphql-js' printSchema of the schema */
  printSchema(): string {
    return this.call(() => {
      if (this.x.goatly_print_schema() !== 1) throw new Error("goatly engine: no schema")
      return this.errorText()
    })
  }

  /** an id for the next execution (callbacks of `execute` get it before it returns) */
  reserveExec(): number {
    const id = this.nextExec++
    if (this.nextExec > 0x7fffffff) this.nextExec = 1
    return id
  }

  /**
   * executes a document (`exec`: from `reserveExec`, the host may prepare state for it; `strict`:
   * every field with a resolver calls it in JS, none runs in the engine)
   */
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
  ): Promise<ExecResult> {
    const id = options.exec ?? this.reserveExec()
    return new Promise<ExecResult>((resolve, reject) => {
      const st: ExecState = {
        json: options.json,
        plainObjects: options.plainObjects ?? true,
        resolve,
        reject,
        done: false,
        waiting: 0,
      }
      this.execs.set(id, st)
      try {
        this.call(() => {
          this.register(doc)
          const flags = (options.json ? 1 : 0) | (options.strict ? 2 : 0)
          const w = this.input
          w.reset()
          const vars = options.variables ?? {}
          const names = doc.variables.filter((n) => Object.hasOwn(vars, n))
          w.obj(names.length)
          for (const n of names) {
            w.str(n)
            this.encodeData(w, vars[n])
          }
          const created = this.withInput(w.bytes(), (p, n) =>
            this.x.goatly_exec_create(id, doc.id, flags, p, n),
          )
          if (created === 0) throw new Error("goatly engine: no schema or document")
          const r = new Reader(this.out())
          if (created === 2) {
            const errors = (this.decode(r) as Array<[string, number[]]>).map(
              ([message, nodes]) => ({ message, nodes }),
            )
            st.done = true
            this.execs.delete(id)
            resolve({
              data: undefined,
              errors: [],
              nodes: [],
              connections: [],
              variableErrors: errors,
            })
            return
          }
          const coerced = this.decode(r, false) as Record<string, unknown>
          options.onVariables?.(coerced)
          this.x.goatly_exec_start(this.host.tick(), id)
          this.afterCall(id)
        })
      } catch (e) {
        this.fail(id, e)
      }
    })
  }

  private fail(id: number, e: unknown) {
    const st = this.execs.get(id)
    this.execs.delete(id)
    if (!this.broken && !this.inCall) this.x.goatly_exec_drop(id)
    if (st && !st.done) {
      st.done = true
      st.reject(e)
    }
  }

  /** after a call into an execution: hand its requests to the host, finish when nothing waits */
  private afterCall(id: number) {
    const st = this.execs.get(id)
    if (!st || st.done) return
    // (read in place: nothing calls the module before it is decoded)
    const r = new Reader(this.out())
    const reqs = this.decode(r) as Array<[number, string, string[], unknown, unknown]>
    for (const [req, type, types, filter, sort] of reqs) {
      st.waiting++
      this.host.materialize({ type, types, filter, sort }).then(
        (views) => {
          if (st.done) return
          try {
            this.putViews(req, views)
            st.waiting--
            this.call(() => {
              this.x.goatly_exec_retry(this.host.tick(), id, req)
              this.afterCall(id)
            })
          } catch (e) {
            this.fail(id, e)
          }
        },
        (e) => this.fail(id, e),
      )
    }
    if (st.waiting === 0 && this.x.goatly_exec_pending(id) === 0) this.finish(id, st)
  }

  private resume(id: number, promise: number, ok: boolean, value: unknown) {
    const st = this.execs.get(id)
    if (!st || st.done) return
    st.waiting--
    try {
      this.call(() => {
        const w = this.input
        w.reset()
        if (ok) this.encodeAnswer(w, id, value)
        else {
          this.writeError(w, value)
        }
        const bytes = w.bytes()
        this.withInput(bytes, (p, n) =>
          this.x.goatly_exec_resume(this.host.tick(), id, promise, ok ? 1 : 0, p, n),
        )
        this.afterCall(id)
      })
    } catch (e) {
      this.fail(id, e)
    }
  }

  private finish(id: number, st: ExecState) {
    if (this.x.goatly_exec_finish(id) !== 1) {
      this.fail(id, new Error("goatly engine: lost execution"))
      return
    }
    // (read in place: decoding calls JS only – node lookups – never the module)
    const r = new Reader(this.out())
    let data: unknown
    if (st.json) data = r.string()
    else data = this.decode(r, st.plainObjects)
    const rawErrors = this.decode(r) as Array<[unknown, unknown[], number]>
    const errors: ExecError[] = []
    for (const [error, path, group] of rawErrors) {
      const keys: Array<string | number> = []
      for (let i = 0; i < path.length; i += PATH_SEGMENT_TYPES)
        keys.push(path[i] as string | number)
      errors.push({ error, path: keys, group })
    }
    const nodes = this.decode(r) as string[]
    const connections = this.decode(r) as string[]
    st.done = true
    this.execs.delete(id)
    st.resolve({ data, errors, nodes, connections })
  }

  private putViews(req: number, v: Views) {
    // (the same views for several requests – the pages of a template – are sent once)
    if (this.putViewsOf.get(v) === this.generation) {
      this.x.goatly_views_share(req)
      return
    }
    const w = this.input
    w.reset()
    w.num(v.tick)
    this.encodeData(w, v.ids)
    this.encodeData(w, v.views)
    this.encodeData(w, v.nodes)
    this.encodeData(w, v.connections)
    this.withInput(w.bytes(), (p, n) => this.x.goatly_views_put(req, p, n))
    this.putViewsOf.set(v, this.generation)
  }

  /** a node query (`nodeModel.findAll/findOne`): node ids and the dependencies it read */
  async query(q: {
    type: string
    types: string[]
    filter: unknown
    sort: unknown
    firstOnly: boolean
  }): Promise<QueryResult> {
    for (let attempt = 0; ; attempt++) {
      const out = this.call(() => {
        const w = this.input
        w.reset()
        w.str(q.type)
        this.encodeData(w, q.types)
        this.encodeData(w, q.filter)
        this.encodeData(w, q.sort)
        w.bool(q.firstOnly)
        const status = this.withInput(w.bytes(), (p, n) =>
          this.x.goatly_query(this.host.tick(), p, n),
        )
        if (status === 2) throw new Error("goatly engine: no schema")
        // (a datastore read or a filter that threw: decoded here, before its handle is released)
        if (status === 3) return { status, error: this.decode(new Reader(this.out())) }
        return { status, r: new Reader(this.out().slice()) }
      })
      if (out.status === 3) throw out.error
      if (out.status === 0) {
        const ids = this.decode(out.r!) as string[]
        const nodes = this.decode(out.r!) as string[]
        const connections = this.decode(out.r!) as string[]
        return { ids, nodes, connections }
      }
      const [[req, type, types, filter, sort]] = this.decode(out.r!) as Array<
        [number, string, string[], unknown, unknown]
      >
      if (attempt > 5) throw new Error("goatly engine: views keep changing")
      const views = await this.host.materialize({ type, types, filter, sort })
      this.call(() => this.putViews(req, views))
    }
  }

  /** drops the nodes and caches (another datastore) */
  reset() {
    if (this.inCall || this.broken) return
    this.sentStructures = undefined
    this.x.goatly_reset()
  }

  /** bytes the engine allocated, and its memory's size */
  memory(): { allocated: number; memory: number } {
    if (this.broken) return { allocated: 0, memory: 0 }
    return { allocated: this.x.goatly_memory(), memory: this.x.memory.buffer.byteLength }
  }

  nodeCount(): number {
    return this.broken ? 0 : this.x.goatly_node_count()
  }

  /** whether an execution or call is in progress (the host must not call the engine then) */
  get busy(): boolean {
    return this.inCall
  }
}
