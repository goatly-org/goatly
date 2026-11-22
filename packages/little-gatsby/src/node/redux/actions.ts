import type {
  FlattenedPlugin,
  Job,
  Node,
  NormalizedConfig,
  Page,
  ProgramState,
  Redirect,
  StaticQueryState,
} from "../types"

/** the plugin an action is dispatched for (a flattened plugin, or just its name) */
export interface ActionPlugin {
  name: string
  [key: string]: unknown
}

/**
 * Fields any action can have: the plugin that dispatched it and the options of the API run it was
 * dispatched in (spread into the action, like Gatsby's `actionOptions`).
 */
export interface ActionBase {
  plugin?: ActionPlugin | null
  traceId?: string
  parentSpan?: unknown
}

/** a babel setting plugins record (little-gatsby doesn't use Babel) */
export interface BabelSetting {
  stage?: string
  [key: string]: unknown
}

/**
 * The actions little-gatsby dispatches, by type: their payload and other fields (besides
 * `ActionBase`'s). Plugins' listeners read some of the other fields, like Gatsby's.
 */
export interface ActionMap {
  SET_PROGRAM: { payload: Partial<ProgramState> }
  SET_SITE_CONFIG: { payload: NormalizedConfig }
  SET_SITE_FLATTENED_PLUGINS: { payload: FlattenedPlugin[] }
  BOOTSTRAP_FINISHED: { payload?: unknown }

  CREATE_NODE: { payload: Node; oldNode?: Node }
  ADD_FIELD_TO_NODE: { payload: Node; addedField?: string }
  /** `deferDigest`: the payload is the datastore's working copy of the parent (changed in place) */
  ADD_CHILD_NODE_TO_PARENT_NODE: { payload: Node; deferDigest?: boolean }
  DELETE_NODE: { payload: Node | undefined; isRecursiveChildrenDelete?: boolean }
  TOUCH_NODE: { payload: string; typeName?: string }

  CREATE_PAGE: { payload: Page; contextModified?: boolean; componentModified?: boolean }
  DELETE_PAGE: { payload: { path: string; component?: string } }
  CREATE_REDIRECT: { payload: Redirect }

  SET_PLUGIN_STATUS: { payload: Record<string, unknown> }

  CREATE_TYPES: { payload: unknown }
  CREATE_FIELD_EXTENSION: { payload: { name: string; extension: unknown } }
  ADD_THIRD_PARTY_SCHEMA: { payload: unknown }
  PRINT_SCHEMA_REQUESTED: { payload: Record<string, unknown> }
  CREATE_RESOLVER_CONTEXT: { payload: Record<string, unknown> }
  CLEAR_SCHEMA_CUSTOMIZATION: { payload?: undefined }
  SET_SCHEMA: { payload: unknown }
  SET_SCHEMA_COMPOSER: { payload: unknown }

  QUERY_EXTRACTED: { payload: { componentPath: string; query: string } }
  REPLACE_STATIC_QUERY: { payload: StaticQueryState }
  REMOVE_STATIC_QUERY: { payload: string }

  SET_WEBPACK_CONFIG: { payload: Record<string, unknown> }
  REPLACE_WEBPACK_CONFIG: { payload: Record<string, unknown> }
  SET_BABEL_OPTIONS: { payload: BabelSetting & { options?: Record<string, unknown> } }
  SET_BABEL_PLUGIN: { payload: BabelSetting }
  SET_BABEL_PRESET: { payload: BabelSetting }

  CREATE_JOB_V2: { payload: { job: Job } }
  END_JOB_V2: { payload: { jobContentDigest: string; result: unknown } }

  SET_REQUEST_HEADERS: { payload: { domain: string; headers: Record<string, string> } }
  ENABLE_STATEFUL_SOURCE_PLUGIN: { payload?: undefined }
}

export type ActionType = keyof ActionMap

/** an action of one of little-gatsby's types */
export type ActionOf<T extends ActionType> = { type: T } & ActionMap[T] & ActionBase

/** any of little-gatsby's actions (a union discriminated by `type`) */
export type Action = { [T in ActionType]: ActionOf<T> }[ActionType]

/**
 * An action of a type little-gatsby doesn't know, e.g. a plugin's own (its listeners get it, no
 * reducer changes the state). Its type is a literal that isn't one of little-gatsby's: those are
 * checked (and a type only known as a `string` could be one).
 */
export type PluginAction<T extends string = string> = ActionBase & {
  type: string extends T ? never : T extends ActionType ? never : T
  payload?: unknown
  [key: string]: unknown
}
