import { Component, type ErrorInfo, type MouseEvent, type ReactNode } from "react"
import { errorMessage } from "./rpc"
import { navigate, nodeHref } from "./router"

export function Badge(props: {
  tone: "accent" | "good" | "warn" | "bad"
  title?: string
  children: ReactNode
}) {
  return (
    <span className={`badge badge-${props.tone}`} title={props.title}>
      {props.children}
    </span>
  )
}

export function Notice({
  tone = "info",
  children,
}: {
  tone?: "info" | "warn" | "bad"
  children: ReactNode
}) {
  return (
    <div className={`notice notice-${tone}`} role={tone === "bad" ? "alert" : "status"}>
      {children}
    </div>
  )
}

export function ErrorNotice({ error, what }: { error: unknown; what: string }) {
  return (
    <Notice tone="bad">
      Could not load {what}: <code>{errorMessage(error)}</code>
    </Notice>
  )
}

/** before a query's first answer: its error, or a loading line */
export function Pending({ error, what }: { error: unknown; what: string }) {
  if (error !== undefined) return <ErrorNotice error={error} what={what} />
  return <p className="muted loading">Loading {what}…</p>
}

export function Section(props: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <header className="row head">
        <h2>{props.title}</h2>
        {props.aside}
      </header>
      {props.children}
    </section>
  )
}

/** a row of a `<dl className="fields">` */
export function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

/** `head`: the header cells; `link`: a click on a row follows its link (see `rowClick`) */
export function Table(props: {
  head: ReactNode
  link?: boolean
  stale?: boolean
  children: ReactNode
}) {
  return (
    <div className={props.stale ? "table-wrap stale" : "table-wrap"}>
      <table className={props.link ? "link-rows" : undefined}>
        <thead>
          <tr>{props.head}</tr>
        </thead>
        <tbody>{props.children}</tbody>
      </table>
    </div>
  )
}

export function Dash() {
  return <span className="muted">–</span>
}

export function PendingBadge() {
  return (
    <Badge tone="warn" title="a newer version waits in memory">
      pending
    </Badge>
  )
}

/** a node's id as a link, its type, and whether it is missing or (a child) has another parent */
export function NodeLink(props: {
  id: string
  type?: string | null
  exists?: boolean
  parentMatches?: boolean
}) {
  return (
    <>
      <a className="mono" href={nodeHref(props.id)} title={props.id}>
        {props.id}
      </a>{" "}
      {props.type && <span className="muted">{props.type}</span>}{" "}
      {props.exists === false ? (
        <Badge tone="bad" title="no node with this id is in the store">
          missing
        </Badge>
      ) : (
        props.parentMatches === false && (
          <Badge tone="warn" title="the child's parent is another node">
            parent mismatch
          </Badge>
        )
      )}
    </>
  )
}

/** a click anywhere on a row follows its link (links and buttons in it handle their own) */
export function rowClick(event: MouseEvent, href: string) {
  const target = event.target as HTMLElement
  if (target.closest("a, button, input, select, label")) return
  if (window.getSelection()?.toString()) return
  navigate(href)
}

interface BoundaryProps {
  /** a new key (e.g. the route) clears the error */
  resetKey: string
  children: ReactNode
}

/** keeps a view that throws while rendering from blanking the whole panel */
export class ErrorBoundary extends Component<BoundaryProps, { error: unknown; key: string }> {
  override state = { error: undefined as unknown, key: this.props.resetKey }

  static getDerivedStateFromError(error: unknown) {
    return { error }
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: { error: unknown; key: string }) {
    return props.resetKey === state.key ? null : { error: undefined, key: props.resetKey }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("[goatly-datastore] view crashed", error, info.componentStack)
  }

  override render() {
    if (this.state.error === undefined) return this.props.children
    return (
      <Notice tone="bad">
        <p>
          This view failed to render: <code>{errorMessage(this.state.error)}</code>
        </p>
        <p>
          <button type="button" onClick={() => this.setState({ error: undefined })}>
            Try again
          </button>{" "}
          <a href="#/">Go to the overview</a>
        </p>
      </Notice>
    )
  }
}
