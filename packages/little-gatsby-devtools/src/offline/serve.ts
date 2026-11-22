import { createDevServer } from "devframe/adapters/dev"
import { createDatastoreDevframe } from "../devframe"
import type { OfflineStore } from "./open"

// `serve`: the Datastore panel over a store opened offline, on its own devframe server on
// localhost, with devframe's one-time-code auth (a browser the CLI opens gets the code in its URL)
// and no HTTP MCP route (it would bypass the code).

/** the port tried first when none is given (devframe moves to a free one when it is taken) */
export const DEFAULT_PORT = 9871

export interface ServeOptions {
  /** pinned: startup fails when it is taken (default: DEFAULT_PORT or a free one) */
  port?: number
  /** open the panel in a browser */
  open?: boolean
}

export interface ServeHandle {
  /** e.g. http://localhost:9871 */
  origin: string
  port: number
  /** the panel's URL */
  url: string
  /** stops the server (the store stays open) */
  close(): Promise<void>
}

/** serves the panel over an opened store */
export async function servePanel(
  opened: OfflineStore,
  options: ServeOptions = {},
): Promise<ServeHandle> {
  // (an offline store does not change: no poller)
  const frame = createDatastoreDevframe(() => opened.store, {
    pollInterval: 0,
    source: () => opened.source,
  })
  const server = await createDevServer(frame, {
    host: "localhost",
    port: options.port,
    defaultPort: DEFAULT_PORT,
    openBrowser: options.open ?? false,
    auth: true,
    mcp: false,
  })
  let closed: Promise<void> | undefined
  return {
    origin: server.origin,
    port: server.port,
    url: `${server.origin}/`,
    close() {
      closed ??= (async () => {
        frame.dispose()
        await server.close()
      })()
      return closed
    },
  }
}
