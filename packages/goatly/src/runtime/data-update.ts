/**
 * Develop only: the dev server announces each change of the site's data (`DATA_UPDATE_EVENT`, with
 * the data's version, one more on each update), and the open pages load their data again.
 *
 * Vite's client doesn't keep the events that arrive before a listener is registered, and the page
 * starts from the data inlined in its document (`window.___dataVersion` is its version): an update
 * announced while the page was loading would leave it showing the old data. So the page asks for
 * the current version once it listens (`DATA_VERSION_EVENT`, answered with a `DATA_UPDATE_EVENT`),
 * and only an update of another version than the data it has counts. (Not only a newer one: the
 * version starts at 0 again when the dev server restarts, and a document from the previous server,
 * e.g. from the browser's cache, would ignore the new server's updates. One server's versions only
 * grow on the page's websocket.)
 */

export const DATA_UPDATE_EVENT = "goatly:data-update"
export const DATA_VERSION_EVENT = "goatly:data-version"

interface Hot {
  on(event: string, cb: (data: any) => void): void
  send(event: string, data?: unknown): void
}

/**
 * Calls `update` on each data update of another version than `version` (the version of the data
 * the page starts from), also on one that was announced before this listened.
 */
export function onDataUpdate(hot: Hot, version: number, update: () => void) {
  hot.on(DATA_UPDATE_EVENT, (data) => {
    const announced: unknown = data?.version
    // (an update without a version, e.g. a plugin's: always)
    if (typeof announced === "number") {
      if (announced === version) return
      version = announced
    }
    update()
  })
  hot.send(DATA_VERSION_EVENT)
}
