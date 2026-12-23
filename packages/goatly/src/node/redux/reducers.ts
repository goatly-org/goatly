import { getDataStore } from "../datastore"
import type { Action, ActionOf, ActionType, PluginAction } from "./actions"
import { recordNodeChange, recordNodeDelete } from "./node-changes"
import { initialState, type State } from "./state"

/** Changes the state in place for actions of these types. */
type Reducer<T extends ActionType> = (s: State, action: ActionOf<T>) => void

/** fromPath → JSON of the redirects stored for it, per state (identical redirects are stored once) */
const redirectIndexes = new WeakMap<State, Map<string, Set<string>>>()

/** the node's stored type, read before the datastore changes */
const storedTypeOf = (id: string | undefined) =>
  id === undefined ? undefined : getDataStore().getNodeType?.(id)

const setNodeField: Reducer<"ADD_FIELD_TO_NODE" | "ADD_CHILD_NODE_TO_PARENT_NODE"> = (
  _s,
  action,
) => {
  const node = action.payload
  const previousType = storedTypeOf(node?.id)
  getDataStore().setNode(node)
  // (deferDigest: the payload is the store's working copy)
  recordNodeChange(node, previousType, "deferDigest" in action && action.deferDigest === true)
}

const setBabel: Reducer<"SET_BABEL_OPTIONS" | "SET_BABEL_PLUGIN" | "SET_BABEL_PRESET"> = (
  s,
  action,
) => {
  const stage = action.payload?.stage ?? "develop"
  const entry = (s.babelrc.stages[stage] ??= { plugins: [], presets: [], options: {} })
  if (action.type === "SET_BABEL_OPTIONS") Object.assign(entry.options, action.payload.options)
  else if (action.type === "SET_BABEL_PLUGIN") entry.plugins.push(action.payload)
  else entry.presets.push(action.payload)
}

const reducers: { [T in ActionType]?: Reducer<T> } = {
  SET_PROGRAM(s, action) {
    s.program = { ...s.program, ...action.payload }
  },
  SET_SITE_CONFIG(s, action) {
    s.config = action.payload
  },
  SET_SITE_FLATTENED_PLUGINS(s, action) {
    // (always a new array, never changed in place: api-runner memoizes the implementers per array)
    s.flattenedPlugins = action.payload
  },

  CREATE_NODE(s, action) {
    const node = action.payload
    const oldNode = action.oldNode
    // (a retyped node leaves its old type too, also when dispatched without oldNode)
    const previousType = oldNode?.internal?.type ?? storedTypeOf(node?.id)
    getDataStore().setNode(node, oldNode)
    recordNodeChange(node, previousType)
    s.nodesTouched.add(node.id)
    if (node.internal.counter && node.internal.counter > s.status.LAST_NODE_COUNTER)
      s.status.LAST_NODE_COUNTER = node.internal.counter
  },
  ADD_FIELD_TO_NODE: setNodeField,
  ADD_CHILD_NODE_TO_PARENT_NODE: setNodeField,
  DELETE_NODE(s, action) {
    const node = action.payload
    if (!node) return
    // the stored type counts (the payload may be a copy), read before the delete
    const storedType = storedTypeOf(node.id)
    getDataStore().deleteNode(node)
    recordNodeDelete(node, storedType)
    s.nodesTouched.delete(node.id)
  },
  TOUCH_NODE(s, action) {
    s.nodesTouched.add(action.payload)
  },

  CREATE_PAGE(s, action) {
    const page = action.payload
    const previous = s.pages.get(page.path)
    // (a page created again with another template: it leaves the old one, like a deleted page)
    if (previous && previous.componentPath !== page.componentPath) removeFromComponent(s, previous)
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
  },
  DELETE_PAGE(s, action) {
    const page = s.pages.get(action.payload.path)
    if (!page) return
    s.pages.delete(page.path)
    removeFromComponent(s, page)
  },
  CREATE_REDIRECT(s, action) {
    // like Gatsby: identical redirects (e.g. from re-running createPages in develop) are kept once
    let index = redirectIndexes.get(s)
    if (!index) redirectIndexes.set(s, (index = new Map()))
    let seen = index.get(action.payload.fromPath)
    if (!seen) index.set(action.payload.fromPath, (seen = new Set()))
    const json = JSON.stringify(action.payload)
    if (seen.has(json)) return
    seen.add(json)
    s.redirects.push(action.payload)
  },

  SET_PLUGIN_STATUS(s, action) {
    const name = action.plugin?.name ?? "unknown"
    s.status.plugins[name] = { ...s.status.plugins[name], ...action.payload }
  },

  CREATE_TYPES(s, action) {
    const types: unknown[] = Array.isArray(action.payload) ? action.payload : [action.payload]
    for (const typeOrTypeDef of types)
      s.schemaCustomization.types.push({ typeOrTypeDef, plugin: action.plugin ?? undefined })
  },
  CREATE_FIELD_EXTENSION(s, action) {
    const { name, extension } = action.payload
    s.schemaCustomization.fieldExtensions[name] = extension
  },
  ADD_THIRD_PARTY_SCHEMA(s, action) {
    s.schemaCustomization.thirdPartySchemas.push(action.payload)
  },
  PRINT_SCHEMA_REQUESTED(s, action) {
    s.schemaCustomization.printConfig = action.payload
  },
  CREATE_RESOLVER_CONTEXT(s, action) {
    s.schemaCustomization.context = { ...s.schemaCustomization.context, ...action.payload }
  },
  CLEAR_SCHEMA_CUSTOMIZATION(s) {
    s.schemaCustomization = {
      ...initialState().schemaCustomization,
      composer: s.schemaCustomization.composer,
    }
  },
  SET_SCHEMA(s, action) {
    s.schema = action.payload
  },
  SET_SCHEMA_COMPOSER(s, action) {
    s.schemaCustomization.composer = action.payload
  },

  QUERY_EXTRACTED(s, action) {
    const component = s.components.get(action.payload.componentPath)
    if (component) component.query = action.payload.query
  },
  REPLACE_STATIC_QUERY(s, action) {
    s.staticQueryComponents.set(action.payload.id, action.payload)
  },
  REMOVE_STATIC_QUERY(s, action) {
    s.staticQueryComponents.delete(action.payload)
  },

  SET_WEBPACK_CONFIG(s, action) {
    s.webpack = deepMerge(s.webpack, action.payload)
  },
  REPLACE_WEBPACK_CONFIG(s, action) {
    s.webpack = action.payload
  },
  SET_BABEL_OPTIONS: setBabel,
  SET_BABEL_PLUGIN: setBabel,
  SET_BABEL_PRESET: setBabel,

  CREATE_JOB_V2(s, action) {
    s.jobsV2.incomplete.set(action.payload.job.contentDigest, { job: action.payload.job })
  },
  END_JOB_V2(s, action) {
    s.jobsV2.incomplete.delete(action.payload.jobContentDigest)
    s.jobsV2.complete.set(action.payload.jobContentDigest, { result: action.payload.result })
  },

  SET_REQUEST_HEADERS(s, action) {
    s.requestHeaders.set(action.payload.domain, action.payload.headers)
  },
  ENABLE_STATEFUL_SOURCE_PLUGIN(s, action) {
    if (action.plugin?.name) s.statefulSourcePlugins.add(action.plugin.name)
  },
}

/**
 * Applies an action to the state (in place). Actions without a reducer (e.g. BOOTSTRAP_FINISHED,
 * or plugins' own) only reach listeners.
 */
export function reduce(s: State, action: Action | PluginAction) {
  if (!Object.hasOwn(reducers, action.type)) return
  // (the action has the reducer's type: a known type's action is checked when it is dispatched)
  const reducer = reducers[action.type as ActionType] as Reducer<ActionType>
  reducer(s, action as Action)
}

/** takes a page off its template's pages, and the template off the components once it has none */
function removeFromComponent(s: State, page: { path: string; componentPath: string }) {
  const component = s.components.get(page.componentPath)
  if (!component) return
  component.pages.delete(page.path)
  if (component.pages.size === 0) s.components.delete(page.componentPath)
}

function deepMerge(target: any, source: any): any {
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
