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
  type Action,
} from "../src/node/redux"
import type { Page } from "../src/node/types"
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
    const actions: Action[] = [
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

  it("checks the payload and fields of goatly's action types", () => {
    // (type checks only: never called)
    const typeChecks = (type: string) => {
      // @ts-expect-error a misspelled payload field
      store.dispatch({ type: "END_JOB_V2", payload: { jobContentDigst: "x", result: 1 } })
      // @ts-expect-error a misspelled action field
      store.dispatch({ type: "TOUCH_NODE", payload: "id", typName: "X" })
      // @ts-expect-error a type only known as a string could be one of goatly's
      store.dispatch({ type, payload: 1 })
      // @ts-expect-error the state has no index signature
      void store.getState().redirect
      // plugins' own action types are not checked
      store.dispatch({ type: "MY_PLUGIN_ACTION", anything: 1 })
    }
    expect(typeChecks).toBeTypeOf("function")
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
    onAction("BOOTSTRAP_FINISHED", internal)
    emitter.on("BOOTSTRAP_FINISHED", plugin)
    store.subscribe(subscriber)
    resetStore()
    store.dispatch({ type: "BOOTSTRAP_FINISHED" })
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

  it("moves a page created again with another template to that template", () => {
    const page = (component: string) =>
      ({
        path: "/a/",
        component,
        componentPath: component,
        componentChunkName: component,
        context: {},
      }) as Page
    const components = () =>
      Object.fromEntries([...store.getState().components].map(([k, c]) => [k, [...c.pages]]))
    store.dispatch({ type: "CREATE_PAGE", payload: page("/src/x.tsx") })
    store.dispatch({ type: "CREATE_PAGE", payload: { ...page("/src/x.tsx"), path: "/b/" } })
    store.dispatch({ type: "CREATE_PAGE", payload: page("/src/y.tsx") })
    expect(components()).toEqual({ "/src/x.tsx": ["/b/"], "/src/y.tsx": ["/a/"] })
    store.dispatch({ type: "CREATE_PAGE", payload: { ...page("/src/y.tsx"), path: "/b/" } })
    expect(components()).toEqual({ "/src/y.tsx": ["/a/", "/b/"] })
    store.dispatch({ type: "DELETE_PAGE", payload: { path: "/a/" } })
    store.dispatch({ type: "DELETE_PAGE", payload: { path: "/b/" } })
    expect(components()).toEqual({})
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
