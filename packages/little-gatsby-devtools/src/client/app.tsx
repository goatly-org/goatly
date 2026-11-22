import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import type { DevframeConnectionStatus } from "devframe/client"
import type { LiveState, Stamp } from "../protocol"
import { RPC } from "../protocol"
import { PanelContext } from "./context"
import icon from "./icon.svg"
import { num, time } from "./format"
import { usePageVisible, useQuery, useStoredBoolean } from "./hooks"
import { NodeDetailView } from "./node"
import { NodesView } from "./nodes"
import { OverviewView } from "./overview"
import { connect, errorMessage, watchLiveState, type Connection } from "./rpc"
import { lastNodesHref, nodesHref, parseHash, useHash } from "./router"
import { Badge, ErrorNotice, Notice } from "./ui"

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

  if (phase.name === "connecting") return <Splash>Connecting to the dev server…</Splash>
  if (phase.name === "failed") {
    return (
      <Splash>
        <Notice tone="bad">
          <p>
            <strong>Could not reach Vite DevTools.</strong> Open this panel from the DevTools dock
            while <code>little-gatsby develop</code> runs with the <code>DevTools()</code> plugin.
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
  const [status, setStatus] = useState<DevframeConnectionStatus>(client.status)
  const [trusted, setTrusted] = useState<boolean | null>(client.isTrusted)
  const [settled, setSettled] = useState(client.isTrusted === true)
  useEffect(() => {
    const offStatus = client.events.on("connection:status", (next) => setStatus(next))
    const offTrust = client.events.on("rpc:is-trusted:updated", (next) => setTrusted(next))
    // give an inherited or stored token a moment before asking for a code
    client
      .ensureTrusted(2000)
      .catch(() => false)
      .then(() => {
        setTrusted(client.isTrusted)
        setStatus(client.status)
        setSettled(true)
      })
    return () => {
      offStatus()
      offTrust()
    }
  }, [client])

  if (trusted) {
    return <Main connection={connection} status={status} />
  }
  if (!settled && status !== "unauthorized") return <Splash>Authorizing…</Splash>
  if (status === "disconnected" || status === "error") {
    return (
      <Splash>
        <Notice tone="bad">
          Disconnected from the dev server
          {client.connectionError ? `: ${client.connectionError.message}` : "."}
        </Notice>
        <button type="button" onClick={() => location.reload()}>
          Reload
        </button>
      </Splash>
    )
  }
  return (
    <Splash>
      <AuthForm connection={connection} />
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
        This browser is not authorized for Vite DevTools yet. Enter the one-time code printed in the
        terminal that runs <code>little-gatsby develop</code>.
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

function changesSince(from: Stamp, to: Stamp, updates: number): number {
  return from.version !== null && to.version !== null ? to.version - from.version : updates
}

function Main({
  connection,
  status,
}: {
  connection: Connection
  status: DevframeConnectionStatus
}) {
  const { call, client } = connection
  const route = parseHash(useHash())
  const visible = usePageVisible()
  const [live, setLive] = useStoredBoolean("lg-datastore:live", true)
  const [tick, setTick] = useState(0)
  const [liveState, setLiveState] = useState<LiveState | null>(null)
  // a change the view has not been refetched for
  const [behind, setBehind] = useState(false)
  // (a stored "paused" setting starts paused)
  const [paused, setPaused] = useState<{ stamp: Stamp | null; updates: number } | null>(() =>
    live ? null : { stamp: null, updates: 0 },
  )
  const seen = useRef(false)

  useEffect(
    () =>
      watchLiveState(client, (state) => {
        setLiveState(state)
        // the first state is what the initial fetch shows
        if (!seen.current) {
          seen.current = true
          setPaused((prev) => (prev && !prev.stamp ? { ...prev, stamp: state.stamp } : prev))
          return
        }
        setBehind(true)
        setPaused((prev) => (prev ? { ...prev, updates: prev.updates + 1 } : prev))
      }),
    [client],
  )

  // refetch at most every 500 ms while changes arrive (live, and the page is visible)
  useEffect(() => {
    if (!behind || !live || !visible) return
    const timer = setTimeout(() => {
      setBehind(false)
      setTick((t) => t + 1)
    }, 500)
    return () => clearTimeout(timer)
  }, [behind, live, visible])

  const toggleLive = (next: boolean) => {
    setLive(next)
    setPaused(next ? null : { stamp: liveState?.stamp ?? null, updates: 0 })
  }
  const refresh = () => {
    setBehind(false)
    setPaused((prev) => (prev ? { stamp: liveState?.stamp ?? null, updates: 0 } : prev))
    setTick((t) => t + 1)
  }

  const summary = useQuery("summary", () => call(RPC.summary), tick, true)
  const panel = useMemo(() => ({ call, tick }), [call, tick])
  const pausedChanges =
    paused && liveState && behind
      ? paused.stamp
        ? changesSince(paused.stamp, liveState.stamp, paused.updates)
        : paused.updates
      : 0

  useEffect(() => {
    const store = summary.data?.store
    document.title =
      route.name === "node"
        ? `${route.id} · Datastore`
        : store
          ? `Datastore (${store})`
          : "Datastore"
  }, [route, summary.data?.store])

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
                <Badge tone="accent" title="the datastore of this develop process">
                  {summary.data.store}
                </Badge>
                <span className="muted" title="nodes in the store">
                  {num(liveState?.stamp.nodes ?? summary.data.nodes)} nodes
                </span>
              </>
            )}
            {liveState && (
              <span
                className="muted hide-narrow"
                title={`version ${liveState.stamp.version ?? "–"}, data ${liveState.stamp.dataId ?? "–"}`}
              >
                changed {time(liveState.changedAt)}
              </span>
            )}
          </div>
          <div className="topbar-actions">
            {paused && pausedChanges > 0 && (
              <span className="paused-count" role="status">
                {num(pausedChanges)} {pausedChanges === 1 ? "change" : "changes"} since paused
              </span>
            )}
            <label className="switch" title="refetch the view when the store changes">
              <input
                type="checkbox"
                role="switch"
                checked={live}
                onChange={(event) => toggleLive(event.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
              Live
            </label>
            <button type="button" onClick={refresh} title="refetch the view now">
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
            Disconnected from the dev server ({status}); the data below may be out of date.{" "}
            <button type="button" className="link" onClick={() => location.reload()}>
              Reload
            </button>
          </Notice>
        )}
        <main className="content">
          {route.name === "overview" && <OverviewView summary={summary} />}
          {route.name === "nodes" && <NodesView params={route} summary={summary} />}
          {route.name === "node" && (
            <NodeDetailView id={route.id} dataId={liveState?.stamp.dataId} />
          )}
          {route.name === "unknown" && (
            <Notice tone="warn">
              Unknown page <code>{route.hash}</code>. <a href="#/">Go to the overview</a>
            </Notice>
          )}
          {summary.error !== undefined && route.name !== "overview" && !summary.data && (
            <ErrorNotice error={summary.error} what="the store summary" />
          )}
        </main>
      </div>
    </PanelContext.Provider>
  )
}
