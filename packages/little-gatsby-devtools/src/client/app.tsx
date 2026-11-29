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
import icon from "./icon.svg"
import { num, time } from "./format"
import { PanelContext, usePageVisible, useQuery } from "./hooks"
import { NodeDetailView } from "./node"
import { NodesView } from "./nodes"
import { OverviewView } from "./overview"
import { connect, errorMessage, watchLiveState, type Connection } from "./rpc"
import { lastNodesHref, nodesHref, parseHash, useHash } from "./router"
import { Badge, ErrorBoundary, ErrorNotice, Notice } from "./ui"

const reload = () => location.reload()

export function App() {
  const [phase, setPhase] = useState<Connection | { error: unknown } | null>(null)
  useEffect(() => {
    let cancelled = false
    connect().then(
      (connection) => !cancelled && setPhase(connection),
      (error: unknown) => !cancelled && setPhase({ error }),
    )
    return () => {
      cancelled = true
    }
  }, [])

  if (!phase) return <Splash>Connecting to the server…</Splash>
  if ("error" in phase) {
    return (
      <Splash action="Retry">
        <Notice tone="bad">
          <p>
            <strong>Could not reach the server of this panel.</strong> Open it from the Vite
            DevTools dock while <code>little-gatsby develop</code> runs with the{" "}
            <code>DevTools()</code> plugin, or from the URL that{" "}
            <code>little-gatsby-devtools serve</code> prints.
          </p>
          <p className="muted">{errorMessage(phase.error)}</p>
        </Notice>
      </Splash>
    )
  }
  return <Gate connection={phase} />
}

/** `action`: a button that reloads the page */
function Splash({ action, children }: { action?: string; children: ReactNode }) {
  return (
    <main className="splash stack">
      <h1 className="brand">
        <img src={icon} alt="" width={18} height={18} /> Datastore
      </h1>
      {children}
      {action && (
        <button type="button" onClick={reload}>
          {action}
        </button>
      )}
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

  if (trusted) return <Main connection={connection} status={status} />
  if (status === "disconnected" || status === "error") {
    return (
      <Splash action="Reload">
        <Notice tone="bad">
          Disconnected from the server
          {client.connectionError ? `: ${client.connectionError.message}` : "."}
        </Notice>
      </Splash>
    )
  }
  return (
    <Splash>
      {/* the code form only once the server refused this browser's token (or it had none) */}
      {status === "unauthorized" && !authorizing ? (
        <AuthForm connection={connection} />
      ) : (
        <p className="muted loading">Authorizing…</p>
      )}
    </Splash>
  )
}

function AuthForm({ connection: { client } }: { connection: Connection }) {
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
  const reissue = () =>
    client.requestAuthCode({ reissue: true }).then(
      () => setMessage("A new code was printed in the terminal."),
      (error: unknown) => setMessage(errorMessage(error)),
    )

  return (
    <form className="stack auth" onSubmit={submit}>
      <p>
        This browser is not authorized for this panel yet. Enter the one-time code printed in the
        terminal that started it (<code>little-gatsby develop</code>, or{" "}
        <code>little-gatsby-devtools serve</code>).
      </p>
      <div className="row">
        <label>
          Code
          <input
            className="mono"
            autoComplete="one-time-code"
            inputMode="numeric"
            autoFocus
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
        </label>
        <button type="submit" className="primary" disabled={busy || !code.trim()}>
          Authorize
        </button>
        <button type="button" onClick={reissue}>
          Print a new code
        </button>
      </div>
      {message && <p className="muted">{message}</p>}
    </form>
  )
}

function Main({
  connection: { call, client },
  status,
}: {
  connection: Connection
  status: DevframeConnectionStatus
}) {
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
  const store = summary.data?.store
  const source = summary.data?.source
  // a store opened from disk does not change: no live updates, only Refresh
  const offline = source?.mode === "offline" ? source : null

  // refetch at most every 500 ms while changes arrive (live, and the page is visible)
  useEffect(() => {
    if (!behind || !live || !visible || offline) return
    const timer = setTimeout(refetch, 500)
    return () => clearTimeout(timer)
  }, [behind, live, visible, offline, refetch])

  const panel = useMemo(() => ({ call, tick, refresh: refetch }), [call, tick, refetch])

  const title =
    route.name === "node"
      ? `${route.id} · Datastore`
      : store
        ? `Datastore (${store}${offline ? ", offline" : ""})`
        : "Datastore"
  useEffect(() => {
    document.title = title
  }, [title])

  const nodesTab = route.name === "nodes" || route.name === "node"
  return (
    <PanelContext.Provider value={panel}>
      <header className="row topbar">
        <a className="brand" href="#/">
          <img src={icon} alt="" width={16} height={16} /> Datastore
        </a>
        <nav className="tabs" aria-label="Views">
          <a href="#/" aria-current={route.name === "overview" ? "page" : undefined}>
            Overview
          </a>
          <a
            href={route.name === "nodes" ? nodesHref() : lastNodesHref()}
            aria-current={nodesTab ? "page" : undefined}
          >
            Nodes
          </a>
        </nav>
        {summary.data && (
          <>
            <Badge
              tone="accent"
              title={
                offline
                  ? `the store saved at ${offline.location}`
                  : "the datastore of this develop process"
              }
            >
              {store}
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
            className="muted wide-only"
            title={`version ${liveState.stamp.version ?? "–"}, snapshot ${liveState.stamp.snapshotId ?? "–"}`}
          >
            changed {time(liveState.changedAt)}
          </span>
        )}
        <div className="row actions">
          {!live && !offline && behind && (
            <span className="small warn" role="status">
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
            className={`dot dot-${status}`}
            role="img"
            aria-label={`connection: ${status}`}
            title={`connection: ${status}`}
          />
        </div>
      </header>
      <main className="stack content">
        {status !== "connected" && status !== "connecting" && (
          <Notice tone="bad">
            Disconnected from the server ({status}); the data below may be out of date.{" "}
            <button type="button" className="link" onClick={reload}>
              Reload
            </button>
          </Notice>
        )}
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
    </PanelContext.Provider>
  )
}
