import { EventEmitter } from "node:events"
import { getDataStore } from "../datastore"
import { createSelfContainedNodeCodec } from "../datastore/codec"
import { nodeDigest } from "../build/incremental"
import type {
  ComponentState,
  FlattenedPlugin,
  Job,
  Node,
  NormalizedConfig,
  Page,
  ProgramState,
  Redirect,
  StaticQueryState,
} from "../types"

export interface SchemaCustomizationState {
  types: Array<{ typeOrTypeDef: unknown; plugin?: { name: string } }>
  fieldExtensions: Record<string, any>
  thirdPartySchemas: unknown[]
  printConfig: null | Record<string, unknown>
  context: Record<string, unknown>
  composer: unknown
}

export interface State {
  program: ProgramState
  config: NormalizedConfig
  flattenedPlugins: FlattenedPlugin[]
  pages: Map<string, Page>
  components: Map<string, ComponentState>
  staticQueryComponents: Map<string, StaticQueryState>
  redirects: Redirect[]
  status: {
    plugins: Record<string, Record<string, unknown>>
    PLUGINS_HASH: string
    LAST_NODE_COUNTER: number
  }
  schema: unknown
  schemaCustomization: SchemaCustomizationState
  inferenceMetadata: { step: string; typeMap: Record<string, unknown> }
  webpack: Record<string, unknown>
  babelrc: {
    stages: Record<string, { plugins: any[]; presets: any[]; options: Record<string, unknown> }>
  }
  jobsV2: { incomplete: Map<string, { job: Job }>; complete: Map<string, { result: unknown }> }
  requestHeaders: Map<string, Record<string, string>>
  statefulSourcePlugins: Set<string>
  /** node ids touched during the current sourcing run (stale node GC) */
  nodesTouched: Set<string>
  /** Kept for plugins poking at legacy state */
  nodes?: Map<string, Node>
  [key: string]: unknown
}

export interface Action {
  type: string
  payload?: any
  plugin?: { name: string; [key: string]: unknown } | null
  [key: string]: unknown
}

function initialState(): State {
  return {
    program: {
      directory: process.cwd(),
      command: "build",
      sitePackageJson: {},
      prefixPaths: false,
      host: "localhost",
      port: 8000,
      extensions: [".mjs", ".js", ".jsx", ".wasm", ".json", ".tsx", ".ts"],
      browserslist: [],
      publicDir: "",
      cacheDir: "",
    },
    config: {
      siteMetadata: {},
      plugins: [],
      pathPrefix: "",
      assetPrefix: "",
      trailingSlash: "always",
      polyfill: false,
      jsxRuntime: "automatic",
      graphqlTypegen: false,
      flags: {},
      mapping: {},
      headers: [],
    },
    flattenedPlugins: [],
    pages: new Map(),
    components: new Map(),
    staticQueryComponents: new Map(),
    redirects: [],
    status: { plugins: {}, PLUGINS_HASH: "", LAST_NODE_COUNTER: 0 },
    schema: null,
    schemaCustomization: {
      types: [],
      fieldExtensions: {},
      thirdPartySchemas: [],
      printConfig: null,
      context: {},
      composer: null,
    },
    inferenceMetadata: { step: "initialBuild", typeMap: {} },
    webpack: {},
    babelrc: { stages: {} },
    jobsV2: { incomplete: new Map(), complete: new Map() },
    requestHeaders: new Map(),
    statefulSourcePlugins: new Set(),
    nodesTouched: new Set(),
  }
}

let state: State = initialState()

/**
 * Internal event emitter – every dispatched action is also emitted under its type,
 * exactly like Gatsby's `emitter` so plugins listening for e.g. `CREATE_PAGE`,
 * `DELETE_PAGE` or `BOOTSTRAP_FINISHED` keep working.
 */
class GatsbyEmitter extends EventEmitter {}
export const emitter = new GatsbyEmitter()
emitter.setMaxListeners(1000)

/** fromPath → JSON of the redirects stored for it (identical redirects are stored once) */
const redirectIndex = new Map<string, Set<string>>()

/**
 * Nodes changed by actions since the process started: id → [digest, type] (null: deleted).
 * Incremental query running applies these to the previous build's node digests instead of
 * reading every node again (for lazy datastores that means not deserializing all nodes).
 */
let nodeChanges = new Map<string, [string, string] | null>()

export function getNodeChanges(): ReadonlyMap<string, [string, string] | null> {
  resolveDeferredDigests(0)
  return nodeChanges
}

/** the changes recorded so far; later changes are recorded from scratch (frees the entries) */
export function takeNodeChanges(): ReadonlyMap<string, [string, string] | null> {
  resolveDeferredDigests(0)
  const taken = nodeChanges
  nodeChanges = new Map()
  return taken
}

/**
 * Node types with created, changed or deleted nodes since the last schema build: inference
 * results of all other types are still valid. `storeEpoch` changes when the store is reset.
 */
const changedTypes = new Set<string>()
let storeEpoch = 0
/** number of node changes since the process started (monotonic) */
let nodeChangeCount = 0

export function getNodeChangeCount() {
  return nodeChangeCount
}
export function getChangedNodeTypes(): ReadonlySet<string> {
  return changedTypes
}
export function clearChangedNodeTypes() {
  changedTypes.clear()
}
export function getStoreEpoch() {
  return storeEpoch
}

/**
 * Change ticks per node type for the query engine's caches of raw node values (id lists, value
 * indexes, projections): the SitePage node createPage creates between two queries of createPages
 * leaves the caches of all other types valid. One counter for all types that never goes back (also
 * not on a store reset), so a tick never repeats a cache stamp of other data.
 */
let typeTick = 0
const typeTicks = new Map<string, number>()
/** changes of unknown type (and store resets) count for every type */
let allTypesTick = 0

function bumpType(type: string) {
  typeTicks.set(type, ++typeTick)
}
function bumpAllTypes() {
  allTypesTick = ++typeTick
}

/** the latest change tick of nodes of these types */
export function getTypesTick(typeNames: readonly string[]): number {
  let tick = allTypesTick
  for (const type of typeNames) {
    const t = typeTicks.get(type)
    if (t !== undefined && t > tick) tick = t
  }
  return tick
}

/**
 * Nodes whose digest is computed later: the datastore's working copies that actions change in place
 * (`getNodeForUpdate`), which nothing else changes – a node that gets many links or fields is
 * digested once. The most recently changed come last; at most MAX_DEFERRED are kept.
 */
const deferredDigests = new Map<string, Node>()
const MAX_DEFERRED = 1000
function resolveDeferredDigests(keep: number) {
  for (const [id, node] of deferredDigests) {
    if (deferredDigests.size <= keep) break
    deferredDigests.delete(id)
    nodeChanges.set(id, [nodeDigest(node), node.internal.type])
  }
}

function recordNodeChange(node: Node | undefined, deferDigest = false) {
  if (node?.id && node.internal?.type) {
    if (deferDigest) {
      deferredDigests.delete(node.id)
      deferredDigests.set(node.id, node)
      if (deferredDigests.size > MAX_DEFERRED) resolveDeferredDigests(MAX_DEFERRED)
    } else {
      deferredDigests.delete(node.id)
      nodeChanges.set(node.id, [nodeDigest(node), node.internal.type])
    }
    changedTypes.add(node.internal.type)
    nodeChangeCount++
    bumpType(node.internal.type)
  } else bumpAllTypes()
}

function reduce(s: State, action: Action) {
  const ds = getDataStore()
  switch (action.type) {
    case "SET_PROGRAM":
      s.program = { ...s.program, ...action.payload }
      break
    case "SET_SITE_CONFIG":
      s.config = action.payload
      break
    case "SET_SITE_FLATTENED_PLUGINS":
      s.flattenedPlugins = action.payload
      break
    case "CREATE_NODE": {
      const node = action.payload as Node
      const oldNode = action.oldNode as Node | undefined
      // (read before setNode: a retyped node leaves its old type too, also when dispatched
      // without oldNode)
      const previousType = oldNode?.internal?.type ?? ds.getNodeType?.(node?.id)
      ds.setNode(node, oldNode)
      recordNodeChange(node)
      if (oldNode?.internal?.type) changedTypes.add(oldNode.internal.type)
      if (previousType !== undefined && previousType !== node?.internal?.type)
        bumpType(previousType)
      s.nodesTouched.add(node.id)
      if (node.internal.counter && node.internal.counter > s.status.LAST_NODE_COUNTER) {
        s.status.LAST_NODE_COUNTER = node.internal.counter
      }
      break
    }
    case "ADD_FIELD_TO_NODE":
    case "ADD_CHILD_NODE_TO_PARENT_NODE": {
      const node = action.payload as Node
      const previousType = ds.getNodeType?.(node?.id)
      ds.setNode(node)
      // (deferDigest: the payload is the store's working copy)
      recordNodeChange(node, action.deferDigest === true)
      if (previousType !== undefined && previousType !== node?.internal?.type)
        bumpType(previousType)
      break
    }
    case "DELETE_NODE": {
      if (action.payload) {
        // the stored type counts (the payload may be a copy), read before the delete
        const storedType = ds.getNodeType?.((action.payload as Node).id)
        ds.deleteNode(action.payload as Node)
        deferredDigests.delete((action.payload as Node).id)
        nodeChanges.set((action.payload as Node).id, null)
        nodeChangeCount++
        const type = (action.payload as Node).internal?.type
        if (type) changedTypes.add(type)
        if (type) bumpType(type)
        if (storedType !== undefined && storedType !== type) bumpType(storedType)
        else if (!type) bumpAllTypes()
        s.nodesTouched.delete((action.payload as Node).id)
      }
      break
    }
    case "TOUCH_NODE":
      s.nodesTouched.add(action.payload as string)
      break
    case "CREATE_PAGE": {
      const page = action.payload as Page
      s.pages.set(page.path, page)
      let component = s.components.get(page.componentPath)
      if (!component) {
        component = {
          componentPath: page.componentPath,
          componentChunkName: page.componentChunkName,
          query: "",
          pages: new Set(),
          isInBootstrap: true,
        }
        s.components.set(page.componentPath, component)
      }
      component.pages.add(page.path)
      break
    }
    case "DELETE_PAGE": {
      const page = s.pages.get(action.payload.path)
      if (page) {
        s.pages.delete(page.path)
        const component = s.components.get(page.componentPath)
        if (component) {
          component.pages.delete(page.path)
          if (component.pages.size === 0) s.components.delete(page.componentPath)
        }
      }
      break
    }
    case "CREATE_REDIRECT": {
      // like Gatsby: identical redirects (e.g. from re-running createPages in develop) are kept once
      const json = JSON.stringify(action.payload)
      let seen = redirectIndex.get(action.payload.fromPath)
      if (!seen) {
        seen = new Set()
        redirectIndex.set(action.payload.fromPath, seen)
      }
      if (!seen.has(json)) {
        seen.add(json)
        s.redirects.push(action.payload)
      }
      break
    }
    case "SET_PLUGIN_STATUS": {
      const name = action.plugin?.name ?? "unknown"
      s.status.plugins[name] = { ...s.status.plugins[name], ...action.payload }
      break
    }
    case "CREATE_TYPES": {
      const types = Array.isArray(action.payload) ? action.payload : [action.payload]
      for (const typeOrTypeDef of types)
        s.schemaCustomization.types.push({ typeOrTypeDef, plugin: action.plugin ?? undefined })
      break
    }
    case "CREATE_FIELD_EXTENSION": {
      const { name, extension } = action.payload
      s.schemaCustomization.fieldExtensions[name] = extension
      break
    }
    case "ADD_THIRD_PARTY_SCHEMA":
      s.schemaCustomization.thirdPartySchemas.push(action.payload)
      break
    case "PRINT_SCHEMA_REQUESTED":
      s.schemaCustomization.printConfig = action.payload
      break
    case "CREATE_RESOLVER_CONTEXT":
      s.schemaCustomization.context = { ...s.schemaCustomization.context, ...action.payload }
      break
    case "CLEAR_SCHEMA_CUSTOMIZATION":
      s.schemaCustomization = {
        ...initialState().schemaCustomization,
        composer: s.schemaCustomization.composer,
      }
      break
    case "SET_SCHEMA":
      s.schema = action.payload
      break
    case "SET_SCHEMA_COMPOSER":
      s.schemaCustomization.composer = action.payload
      break
    case "QUERY_EXTRACTED": {
      const component = s.components.get(action.payload.componentPath)
      if (component) component.query = action.payload.query
      break
    }
    case "REPLACE_STATIC_QUERY":
      s.staticQueryComponents.set(action.payload.id, action.payload)
      break
    case "REMOVE_STATIC_QUERY":
      s.staticQueryComponents.delete(action.payload)
      break
    case "SET_WEBPACK_CONFIG":
      s.webpack = deepMerge(s.webpack, action.payload)
      break
    case "REPLACE_WEBPACK_CONFIG":
      s.webpack = action.payload
      break
    case "SET_BABEL_OPTIONS":
    case "SET_BABEL_PLUGIN":
    case "SET_BABEL_PRESET": {
      const stage = (action.payload?.stage as string) ?? "develop"
      const entry = (s.babelrc.stages[stage] ??= { plugins: [], presets: [], options: {} })
      if (action.type === "SET_BABEL_OPTIONS") Object.assign(entry.options, action.payload.options)
      if (action.type === "SET_BABEL_PLUGIN") entry.plugins.push(action.payload)
      if (action.type === "SET_BABEL_PRESET") entry.presets.push(action.payload)
      break
    }
    case "CREATE_JOB_V2":
      s.jobsV2.incomplete.set(action.payload.job.contentDigest, { job: action.payload.job })
      break
    case "END_JOB_V2":
      s.jobsV2.incomplete.delete(action.payload.jobContentDigest)
      s.jobsV2.complete.set(action.payload.jobContentDigest, { result: action.payload.result })
      break
    case "SET_REQUEST_HEADERS":
      s.requestHeaders.set(action.payload.domain, action.payload.headers)
      break
    case "ENABLE_STATEFUL_SOURCE_PLUGIN":
      if (action.plugin?.name) s.statefulSourcePlugins.add(action.plugin.name)
      break
  }
}

export function deepMerge(target: any, source: any): any {
  if (Array.isArray(target) && Array.isArray(source)) return [...target, ...source]
  if (isPlainObject(target) && isPlainObject(source)) {
    const out: any = { ...target }
    for (const key of Object.keys(source))
      out[key] = key in target ? deepMerge(target[key], source[key]) : source[key]
    return out
  }
  return source
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === "object" &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  )
}

type Listener = () => void
const listeners = new Set<Listener>()

function dispatchOne(action: Action) {
  if (!action || typeof action !== "object") return
  reduce(state, action)
  emitter.emit(action.type, action.deferDigest === true ? listenerAction(action) : action)
  if (listeners.size) for (const l of listeners) l()
}

/**
 * The action listeners get for an action whose payload is the datastore's working copy
 * (`deferDigest`, from createParentChildLink): its payload is the node as of this action, a separate
 * object made when it is first read, never the working copy itself (that one changes with later
 * links, and changing it would change the stored node).
 */
function listenerAction(action: Action): Action {
  const { payload: work, deferDigest: _, ...rest } = action as Action & { payload: Node }
  const linked = work.children.length
  let node: Node | undefined
  return Object.defineProperty(rest, "payload", {
    enumerable: true,
    configurable: true,
    get: () => (node ??= snapshotOf(work, linked)),
    // (a listener may replace or delete it, like any action's payload)
    set: (value: unknown) => {
      Object.defineProperty(rest, "payload", {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    },
  })
}
const snapshotCodec = createSelfContainedNodeCodec()
/**
 * A copy of a working copy as of an action, decoded like a read. Its children are the first
 * `linked` ids of the working copy's (they only grow, by push), copied when they are read: listeners
 * that look at other fields (e.g. `internal.type`) don't copy a long array on every link.
 */
function snapshotOf(work: Node, linked: number): Node {
  const node = snapshotCodec.unpack(snapshotCodec.pack({ ...work, children: null })) as Node
  let children: string[] | undefined
  Object.defineProperty(node, "children", {
    enumerable: true,
    configurable: true,
    get: () => (children ??= work.children.slice(0, linked)),
    set: (value: string[]) => {
      children = value
    },
  })
  return node
}

/**
 * A tiny redux compatible store. Supports dispatching arrays of actions and thunks,
 * like Gatsby's store (which uses redux-thunk + multi middleware).
 */
export const store = {
  getState(): State {
    return state
  },
  dispatch(action: Action | Action[] | ((dispatch: any, getState: () => State) => any)): any {
    if (typeof action === "function") return action(store.dispatch, store.getState)
    if (Array.isArray(action)) {
      for (const a of action) store.dispatch(a)
      return action
    }
    dispatchOne(action)
    return action
  },
  subscribe(listener: Listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  replaceReducer() {
    throw new Error("replaceReducer is not supported by little-gatsby")
  },
}

export function resetStore() {
  state = initialState()
  redirectIndex.clear()
  nodeChanges.clear()
  deferredDigests.clear()
  changedTypes.clear()
  typeTicks.clear()
  bumpAllTypes()
  storeEpoch++
  emitter.removeAllListeners()
  listeners.clear()
}
