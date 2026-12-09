import { describe, expect, it } from "vitest"
import { DATA_UPDATE_EVENT, DATA_VERSION_EVENT, onDataUpdate } from "../src/runtime/data-update"

/** Vite's client: events that arrive before a listener are dropped */
function fakeHot() {
  const listeners = new Map<string, Array<(data: any) => void>>()
  const sent: Array<[string, unknown]> = []
  return {
    sent,
    on(event: string, cb: (data: any) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), cb])
    },
    send(event: string, data?: unknown) {
      sent.push([event, data])
    },
    emit(event: string, data: unknown) {
      for (const cb of listeners.get(event) ?? []) cb(data)
    },
  }
}

describe("develop data updates in the browser", () => {
  it("asks for the data's version once it listens", () => {
    const hot = fakeHot()
    let updates = 0
    onDataUpdate(hot, 3, () => updates++)
    expect(hot.sent).toEqual([[DATA_VERSION_EVENT, undefined]])
    expect(updates).toBe(0)
  })

  it("updates once for an update announced before it listened (the answer is newer)", () => {
    const hot = fakeHot()
    let updates = 0
    onDataUpdate(hot, 3, () => updates++)
    hot.emit(DATA_UPDATE_EVENT, { version: 4 })
    expect(updates).toBe(1)
    // the same update again (its announcement and the answer to the question): once
    hot.emit(DATA_UPDATE_EVENT, { version: 4 })
    expect(updates).toBe(1)
    hot.emit(DATA_UPDATE_EVENT, { version: 5 })
    expect(updates).toBe(2)
  })

  it("ignores the version of the data the page has", () => {
    const hot = fakeHot()
    let updates = 0
    onDataUpdate(hot, 3, () => updates++)
    hot.emit(DATA_UPDATE_EVENT, { version: 3 })
    expect(updates).toBe(0)
  })

  it("updates for an older version (the dev server restarted)", () => {
    const hot = fakeHot()
    let updates = 0
    // a document from the previous server: the new one answers with its own version
    onDataUpdate(hot, 12, () => updates++)
    hot.emit(DATA_UPDATE_EVENT, { version: 0 })
    expect(updates).toBe(1)
    hot.emit(DATA_UPDATE_EVENT, { version: 0 })
    expect(updates).toBe(1)
    hot.emit(DATA_UPDATE_EVENT, { version: 1 })
    expect(updates).toBe(2)
  })

  it("always updates for an update without a version", () => {
    const hot = fakeHot()
    let updates = 0
    onDataUpdate(hot, 3, () => updates++)
    hot.emit(DATA_UPDATE_EVENT, {})
    hot.emit(DATA_UPDATE_EVENT, undefined)
    expect(updates).toBe(2)
  })
})
