import { createDevServer } from "devframe/adapters/dev"
import { createDatastoreDevframe } from "../devframe"
import type { OfflineStore } from "./open"

// `serve`: the Datastore panel over a store opened offline, on its own devframe server (no Vite,
// no DevTools): the same RPC functions and client as in develop, the summary saying where the
// store comes from. Loopback only; devframe's one-time-code auth is on unless asked otherwise (a
// browser the CLI opens gets the code in its URL); no HTTP MCP route (it would bypass the code:
// `little-gatsby-devtools mcp` is the MCP server).

/** the hosts serve binds to */
export const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"] as const
/** the port tried first when none is given (devframe moves to a free one when it is taken) */
export const DEFAULT_PORT = 9871

export interface ServeOptions {
  /** one of LOOPBACK_HOSTS (default localhost) */
  host?: string
  /** pinned: startup fails when it is taken (default: DEFAULT_PORT or a free one) */
  port?: number
  /** open the panel in a browser */
  open?: boolean
  /** devframe's one-time-code auth (default true) */
  auth?: boolean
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
  const host = options.host ?? "localhost"
  if (!(LOOPBACK_HOSTS as readonly string[]).includes(host))
    throw new Error(`the host must be one of ${LOOPBACK_HOSTS.join(", ")} (got ${host})`)
  // (an offline store does not change: no poller)
  const frame = createDatastoreDevframe(() => opened.store, {
    pollInterval: 0,
    source: () => opened.source,
  })
  const server = await createDevServer(frame, {
    host,
    port: options.port,
    defaultPort: DEFAULT_PORT,
    openBrowser: options.open ?? false,
    auth: options.auth !== false,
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
