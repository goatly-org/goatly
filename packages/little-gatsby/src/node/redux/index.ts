import { EventEmitter } from "node:events"
import { createSelfContainedNodeCodec } from "../datastore/codec"
import type { Node } from "../types"
import { resetNodeChanges } from "./node-changes"
import { reduce } from "./reducers"
import type { Action, ActionOf, ActionType, PluginAction } from "./actions"
import { initialState, type State } from "./state"

export type {
  Action,
  ActionBase,
  ActionMap,
  ActionOf,
  ActionPlugin,
  ActionType,
  PluginAction,
} from "./actions"
export type { SchemaCustomizationState, State } from "./state"
export { deepMerge } from "./reducers"
export {
  clearChangedNodeTypes,
  getChangedNodeTypes,
  getNodeChangeCount,
  getNodeChanges,
  getStoreEpoch,
  getTypesTick,
  takeNodeChanges,
} from "./node-changes"

let state: State = initialState()

/**
 * Internal event emitter – every dispatched action is also emitted under its type,
 * exactly like Gatsby's `emitter` so plugins listening for e.g. `CREATE_PAGE`,
 * `DELETE_PAGE` or `BOOTSTRAP_FINISHED` keep working.
 */
class GatsbyEmitter extends EventEmitter {}
export const emitter = new GatsbyEmitter()
emitter.setMaxListeners(1000)

/** listeners of little-gatsby itself, which stay attached when the store is reset */
const internalActionListeners: Array<[type: string, listener: (action: any) => void]> = []

/**
 * Listens to actions of a type for as long as the process runs: unlike `emitter.on`, the listener
 * stays attached when the store is reset (`resetStore` detaches the listeners plugins added).
 */
export function onAction<T extends ActionType>(type: T, listener: (action: ActionOf<T>) => void) {
  internalActionListeners.push([type, listener])
  emitter.on(type, listener)
}

type Listener = () => void
/**
 * Copied on change, never changed in place: a dispatch notifies the listeners subscribed when it
 * started, like redux (also when a listener subscribes or unsubscribes during the dispatch).
 */
let listeners: readonly Listener[] = []

type Thunk<R = unknown> = (dispatch: Dispatch, getState: () => State) => R
/**
 * Like Gatsby's store (redux-thunk and redux-multi): an action, an array of actions or a thunk.
 * The payload and fields of little-gatsby's action types are checked; other types (plugins' own)
 * only reach listeners.
 */
interface Dispatch {
  <R>(thunk: Thunk<R>): R
  (action: Action): Action
  (actions: Action[]): Action[]
  <T extends string>(action: PluginAction<T>): PluginAction<T>
}

function assertAction(action: unknown): asserts action is Action | PluginAction {
  if (action === null || typeof action !== "object")
    throw new TypeError(`Actions must be objects, arrays of actions or functions, got ${action}`)
  if (typeof (action as Action).type !== "string")
    throw new TypeError(
      `Actions must have a string "type" property, got ${JSON.stringify((action as Action).type)}`,
    )
}

function dispatchOne(action: unknown) {
  assertAction(action)
  reduce(state, action)
  emitter.emit(
    action.type,
    action.type === "ADD_CHILD_NODE_TO_PARENT_NODE" && action.deferDigest === true
      ? listenerAction(action as ActionOf<"ADD_CHILD_NODE_TO_PARENT_NODE">)
      : action,
  )
  const current = listeners
  for (let i = 0; i < current.length; i++) current[i]()
}

/**
 * The action listeners get for an action whose payload is the datastore's working copy
 * (`deferDigest`, from createParentChildLink): its payload is the node as of this action, a separate
 * object made when it is first read, never the working copy itself (that one changes with later
 * links, and changing it would change the stored node).
 */
function listenerAction(
  action: ActionOf<"ADD_CHILD_NODE_TO_PARENT_NODE">,
): ActionOf<"ADD_CHILD_NODE_TO_PARENT_NODE"> {
  const { payload: work, deferDigest: _, ...rest } = action
  const linked = work.children.length
  let node: Node | undefined
  return Object.defineProperty(rest as typeof action, "payload", {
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
const dispatch = ((action: Action | PluginAction | Action[] | Thunk): unknown => {
  if (typeof action === "function") return action(dispatch, getState)
  if (Array.isArray(action)) {
    // (each dispatched on its own: also nested arrays and thunks, like redux-multi)
    for (const a of action) dispatch(a)
    return action
  }
  dispatchOne(action)
  return action
}) as Dispatch

function getState(): State {
  return state
}

export const store = {
  getState,
  dispatch,
  subscribe(listener: Listener): () => void {
    if (typeof listener !== "function")
      throw new TypeError(`Expected the listener to be a function, got ${typeof listener}`)
    // (its own entry: like redux, a function subscribed twice is called twice and each
    // unsubscribe removes one subscription)
    const entry: Listener = () => listener()
    listeners = [...listeners, entry]
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      listeners = listeners.filter((l) => l !== entry)
    }
  },
  replaceReducer(): never {
    throw new Error("replaceReducer is not supported by little-gatsby")
  },
}

/**
 * A fresh state, as when the process started. Listeners plugins added (`emitter.on`,
 * `store.subscribe`) are detached; those of little-gatsby itself (`onAction`) stay.
 */
export function resetStore() {
  state = initialState()
  resetNodeChanges()
  emitter.removeAllListeners()
  for (const [type, listener] of internalActionListeners) emitter.on(type, listener)
  listeners = []
}
