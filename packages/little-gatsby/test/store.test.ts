import { beforeEach, describe, expect, it, vi } from "vitest"
import { getDataStore } from "../src/node/datastore"
import {
  clearChangedNodeTypes,
  emitter,
  getChangedNodeTypes,
  getTypesTick,
  onAction,
  resetStore,
  store,
} from "../src/node/redux"
import { freshState } from "./helpers"

const node = (type: string, id: string) => ({
  id,
  parent: null,
  children: [],
  internal: { type, contentDigest: `${type}-${id}`, counter: 1 },
})

beforeEach(() => freshState())

describe("store", () => {
  it("dispatches arrays of actions and thunks", () => {
    const seen: string[] = []
    const unsubscribe = store.subscribe(() => seen.push("tick"))
    const actions = [
      { type: "SET_PROGRAM", payload: { port: 1 } },
      { type: "SET_PROGRAM", payload: { host: "h" } },
    ]
    expect(store.dispatch(actions)).toBe(actions)
    expect(seen).toEqual(["tick", "tick"])
    const result = store.dispatch((dispatch, getState) => {
      dispatch({ type: "SET_PROGRAM", payload: { port: getState().program.port + 1 } })
      return "done"
    })
    expect(result).toBe("done")
    expect(store.getState().program).toMatchObject({ port: 2, host: "h" })
    unsubscribe()
  })

  it("rejects actions that are not objects with a string type, like redux", () => {
    expect(() => store.dispatch(undefined as any)).toThrow(TypeError)
    expect(() => store.dispatch({ payload: 1 } as any)).toThrow(/string "type"/)
    expect(() => store.dispatch([{ type: 1 }] as any)).toThrow(TypeError)
    expect(() => store.subscribe("nope" as any)).toThrow(TypeError)
  })

  it("passes actions without a reducer on to listeners", () => {
    const listener = vi.fn()
    emitter.on("MY_PLUGIN_ACTION", listener)
    store.dispatch({ type: "MY_PLUGIN_ACTION", payload: 1 })
    store.dispatch({ type: "constructor" })
    expect(listener).toHaveBeenCalledWith({ type: "MY_PLUGIN_ACTION", payload: 1 })
  })

  it("notifies the listeners subscribed when a dispatch started", () => {
    const calls: string[] = []
    const late = () => calls.push("late")
    let unsubscribeSecond = () => {}
    const unsubscribeFirst = store.subscribe(() => {
      calls.push("first")
      // neither affects the current dispatch
      unsubscribeSecond()
      store.subscribe(late)
    })
    unsubscribeSecond = store.subscribe(() => calls.push("second"))
    store.dispatch({ type: "PING" })
    expect(calls).toEqual(["first", "second"])
    calls.length = 0
    unsubscribeFirst()
    store.dispatch({ type: "PING" })
    expect(calls).toEqual(["late"])
  })

  it("keeps each subscription of the same function separately", () => {
    const listener = vi.fn()
    const unsubscribeA = store.subscribe(listener)
    store.subscribe(listener)
    store.dispatch({ type: "PING" })
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribeA()
    unsubscribeA()
    store.dispatch({ type: "PING" })
    expect(listener).toHaveBeenCalledTimes(3)
  })

  it("detaches plugins' listeners on reset but keeps onAction listeners", () => {
    const internal = vi.fn()
    const plugin = vi.fn()
    const subscriber = vi.fn()
    onAction("RESET_TEST", internal)
    emitter.on("RESET_TEST", plugin)
    store.subscribe(subscriber)
    resetStore()
    store.dispatch({ type: "RESET_TEST" })
    expect(internal).toHaveBeenCalledTimes(1)
    expect(plugin).not.toHaveBeenCalled()
    expect(subscriber).not.toHaveBeenCalled()
  })

  it("stores identical redirects once, per state", () => {
    const redirect = { fromPath: "/a", toPath: "/b" }
    store.dispatch({ type: "CREATE_REDIRECT", payload: redirect })
    store.dispatch({ type: "CREATE_REDIRECT", payload: { ...redirect } })
    store.dispatch({ type: "CREATE_REDIRECT", payload: { ...redirect, isPermanent: true } })
    expect(store.getState().redirects).toHaveLength(2)
    freshState()
    store.dispatch({ type: "CREATE_REDIRECT", payload: redirect })
    expect(store.getState().redirects).toEqual([redirect])
  })

  it("counts a retyped node as a change of its old type", () => {
    store.dispatch({ type: "CREATE_NODE", payload: node("Old", "n") })
    clearChangedNodeTypes()
    const before = getTypesTick(["Old"])
    // a node changed in place without CREATE_NODE (e.g. by a field action)
    store.dispatch({ type: "ADD_FIELD_TO_NODE", payload: node("New", "n") })
    expect([...getChangedNodeTypes()].sort()).toEqual(["New", "Old"])
    expect(getTypesTick(["Old"])).toBeGreaterThan(before)
    expect(getDataStore().getNode("n")?.internal.type).toBe("New")
  })
})
