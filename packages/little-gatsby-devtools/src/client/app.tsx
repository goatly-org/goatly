import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react"
import type { DevframeConnectionStatus } from "devframe/client"
import type { LiveState } from "../protocol"
import { RPC } from "../protocol"
import { PanelContext } from "./context"
import icon from "./icon.svg"
import { num, time } from "./format"
import { usePageVisible, useQuery } from "./hooks"
import { NodeDetailView } from "./node"
import { NodesView } from "./nodes"
import { OverviewView } from "./overview"
import { connect, errorMessage, watchLiveState, type Connection } from "./rpc"
import { lastNodesHref, nodesHref, parseHash, useHash } from "./router"
import { offlineSource } from "./source"
import { Badge, ErrorBoundary, ErrorNotice, Notice } from "./ui"

type Phase =
  | { name: "connecting" }
  | { name: "failed"; error: unknown }
  | { name: "ready"; connection: Connection }

export function App() {
  const [phase, setPhase] = useState<Phase>({ name: "connecting" })
  useEffect(() => {
    let cancelled = false
    connect().then(
      (connection) => !cancelled && setPhase({ name: "ready", connection }),
      (error: unknown) => !cancelled && setPhase({ name: "failed", error }),
    )
    return () => {
      cancelled = true
    }
  }, [])

  if (phase.name === "connecting") return <Splash>Connecting to the server…</Splash>
  if (phase.name === "failed") {
    return (
      <Splash>
        <Notice tone="bad">
          <p>
            <strong>Could not reach the server of this panel.</strong> Open it from the Vite
            DevTools dock while <code>little-gatsby develop</code> runs with the{" "}
            <code>DevTools()</code> plugin, or from the URL that{" "}
            <code>little-gatsby-devtools serve</code> prints.
          </p>
          <p className="muted">{errorMessage(phase.error)}</p>
        </Notice>
        <button type="button" onClick={() => location.reload()}>
          Retry
        </button>
      </Splash>
    )
  }
  return <Gate connection={phase.connection} />
}

function Splash({ children }: { children: ReactNode }) {
  return (
    <main className="splash">
      <h1 className="brand">
        <img src={icon} alt="" width={18} height={18} /> Datastore
      </h1>
      {children}
    </main>
  )
}

/** waits for trust: inherited in the dock, a one-time code in a tab of its own */
function Gate({ connection }: { connection: Connection }) {
  const { client } = connection
  // read from the client on each event: nothing that changed before the subscription is missed
  const subscribe = useCallback(
    (onChange: () => void) => {
      const offStatus = client.events.on("connection:status", onChange)
      const offTrust = client.events.on("rpc:is-trusted:updated", onChange)
      return () => {
        offStatus()
        offTrust()
      }
    },
    [client],
  )
  const status = useSyncExternalStore(subscribe, () => client.status)
  const trusted = useSyncExternalStore(subscribe, () => client.isTrusted)
  // the URL's one-time code is being exchanged: no form yet (it would have another code printed)
  const [authorizing, setAuthorizing] = useState(connection.authorizing !== null)
  useEffect(() => {
    let cancelled = false
    void connection.authorizing?.finally(() => !cancelled && setAuthorizing(false))
    return () => {
      cancelled = true
    }
  }, [connection])

  if (trusted) {
    return <Main connection={connection} status={status} />
  }
  if (status === "disconnected" || status === "error") {
    return (
      <Splash>
        <Notice tone="bad">
          Disconnected from the server
          {client.connectionError ? `: ${client.connectionError.message}` : "."}
        </Notice>
        <button type="button" onClick={() => location.reload()}>
          Reload
        </button>
      </Splash>
    )
  }
  // the code form only once the server refused this browser's token (or it had none)
  if (status === "unauthorized" && !authorizing) {
    return (
      <Splash>
        <AuthForm connection={connection} />
      </Splash>
    )
  }
  return (
    <Splash>
      <p className="muted loading">Authorizing…</p>
    </Splash>
  )
}

function AuthForm({ connection }: { connection: Connection }) {
  const { client } = connection
  const [code, setCode] = useState("")
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    // the server prints each code at most once; ask for it to be printed now
    client.requestAuthCode().catch(() => {})
  }, [client])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const value = code.trim()
    if (!value) return
    setBusy(true)
    setMessage(null)
    try {
      if (!(await client.requestTrustWithCode(value))) setMessage("That code was not accepted.")
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="auth" onSubmit={submit}>
      <p>
        This browser is not authorized for this panel yet. Enter the one-time code printed in the
        terminal that started it (<code>little-gatsby develop</code>, or{" "}
        <code>little-gatsby-devtools serve</code>).
      </p>
      <div className="auth-row">
        <label htmlFor="auth-code">Code</label>
        <input
          id="auth-code"
          className="mono"
          autoComplete="one-time-code"
          inputMode="numeric"
          autoFocus
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
        <button type="submit" className="primary" disabled={busy || !code.trim()}>
          Authorize
        </button>
        <button
          type="button"
          onClick={() =>
            client.requestAuthCode({ reissue: true }).then(
              () => setMessage("A new code was printed in the terminal."),
              (error: unknown) => setMessage(errorMessage(error)),
            )
          }
        >
          Print a new code
        </button>
      </div>
      {message && <p className="muted">{message}</p>}
    </form>
  )
}

function Main({
  connection,
  status,
}: {
  connection: Connection
  status: DevframeConnectionStatus
}) {
  const { call, client } = connection
  const hash = useHash()
  const route = parseHash(hash)
  const visible = usePageVisible()
  const [live, setLive] = useState(true)
  const [tick, setTick] = useState(0)
  const [liveState, setLiveState] = useState<LiveState | null>(null)
  // a change the view has not been refetched for
  const [behind, setBehind] = useState(false)

  useEffect(() => {
    let first = true
    return watchLiveState(client, (state) => {
      setLiveState(state)
      // the first state is what the initial fetch shows
      if (first) first = false
      else setBehind(true)
    })
  }, [client])

  const refetch = useCallback(() => {
    setBehind(false)
    setTick((t) => t + 1)
  }, [])

  const summary = useQuery("summary", () => call(RPC.summary), tick, true)
  // a store opened from disk does not change: no live updates, only Refresh
  const offline = offlineSource(summary.data)
  const isOffline = offline !== null

  // refetch at most every 500 ms while changes arrive (live, and the page is visible)
  useEffect(() => {
    if (!behind || !live || !visible || isOffline) return
    const timer = setTimeout(refetch, 500)
    return () => clearTimeout(timer)
  }, [behind, live, visible, isOffline, refetch])

  const panel = useMemo(() => ({ call, tick, refresh: refetch }), [call, tick, refetch])
  const storeTitle = !offline
    ? "the datastore of this develop process"
    : offline.archive === null
      ? `the store saved at ${offline.location}`
      : `the store saved in ${offline.archive} (read from a temporary copy at ${offline.location})`

  useEffect(() => {
    const store = summary.data?.store
    document.title =
      route.name === "node"
        ? `${route.id} · Datastore`
        : store
          ? `Datastore (${store}${isOffline ? ", offline" : ""})`
          : "Datastore"
  }, [route, summary.data?.store, isOffline])

  return (
    <PanelContext.Provider value={panel}>
      <div className="app">
        <header className="topbar">
          <a className="brand" href="#/">
            <img src={icon} alt="" width={16} height={16} /> Datastore
          </a>
          <nav className="tabs" aria-label="Views">
            <a href="#/" aria-current={route.name === "overview" ? "page" : undefined}>
              Overview
            </a>
            <a
              href={route.name === "nodes" ? nodesHref() : lastNodesHref()}
              aria-current={route.name === "nodes" || route.name === "node" ? "page" : undefined}
            >
              Nodes
            </a>
          </nav>
          <div className="topbar-info">
            {summary.data && (
              <>
                <Badge tone="accent" title={storeTitle}>
                  {summary.data.store}
                </Badge>
                {offline && (
                  <Badge tone="warn" title={`opened read-only: ${offline.input}`}>
                    offline
                  </Badge>
                )}
                <span className="muted" title="nodes in the store">
                  {num(liveState?.stamp.nodes ?? summary.data.nodes)} nodes
                </span>
              </>
            )}
            {liveState && !offline && (
              <span
                className="muted hide-narrow"
                title={`version ${liveState.stamp.version ?? "–"}, data ${liveState.stamp.dataId ?? "–"}`}
              >
                changed {time(liveState.changedAt)}
              </span>
            )}
          </div>
          <div className="topbar-actions">
            {!live && !offline && behind && (
              <span className="paused-count" role="status">
                changes since paused
              </span>
            )}
            {!offline && (
              <label className="live" title="refetch the view when the store changes">
                <input
                  type="checkbox"
                  role="switch"
                  checked={live}
                  onChange={(event) => setLive(event.target.checked)}
                />
                Live
              </label>
            )}
            <button type="button" onClick={refetch} title="refetch the view now">
              Refresh
            </button>
            <span
              className={`status-dot status-${status}`}
              role="img"
              aria-label={`connection: ${status}`}
              title={`connection: ${status}`}
            />
          </div>
        </header>
        {status !== "connected" && status !== "connecting" && (
          <Notice tone="bad">
            Disconnected from the server ({status}); the data below may be out of date.{" "}
            <button type="button" className="link" onClick={() => location.reload()}>
              Reload
            </button>
          </Notice>
        )}
        <main className="content">
          <ErrorBoundary resetKey={hash}>
            {route.name === "overview" && <OverviewView summary={summary} />}
            {route.name === "nodes" && <NodesView params={route} summary={summary} />}
            {route.name === "node" && <NodeDetailView id={route.id} />}
            {route.name === "unknown" && (
              <Notice tone="warn">
                Unknown page <code>{route.hash}</code>. <a href="#/">Go to the overview</a>
              </Notice>
            )}
            {summary.error !== undefined && route.name !== "overview" && !summary.data && (
              <ErrorNotice error={summary.error} what="the store summary" />
            )}
          </ErrorBoundary>
        </main>
      </div>
    </PanelContext.Provider>
  )
}
