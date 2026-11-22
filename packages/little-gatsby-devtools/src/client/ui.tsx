import { Component, type ErrorInfo, type MouseEvent, type ReactNode } from "react"
import { errorMessage } from "./rpc"
import { navigate, nodeHref } from "./router"

export function Badge({
  tone = "neutral",
  title,
  children,
}: {
  tone?: "neutral" | "accent" | "warn" | "bad" | "good"
  title?: string
  children: ReactNode
}) {
  return (
    <span className={`badge badge-${tone}`} title={title}>
      {children}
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

export function Loading({ what }: { what: string }) {
  return <p className="muted loading">Loading {what}…</p>
}

export function Section({
  title,
  aside,
  children,
}: {
  title: ReactNode
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="section">
      <header className="section-head">
        <h2>{title}</h2>
        {aside}
      </header>
      {children}
    </section>
  )
}

/** a definition list of `Field`s */
export function Fields({ children }: { children: ReactNode }) {
  return <dl className="fields">{children}</dl>
}

export function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <code className="mono" title={title}>
      {children}
    </code>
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
export function NodeLink({
  id,
  type = null,
  exists = true,
  parentMatches = true,
}: {
  id: string
  type?: string | null
  exists?: boolean
  parentMatches?: boolean
}) {
  return (
    <>
      <a className="mono" href={nodeHref(id)} title={id}>
        {id}
      </a>{" "}
      {type && <span className="muted">{type}</span>}{" "}
      {!exists ? (
        <Badge tone="bad" title="no node with this id is in the store">
          missing
        </Badge>
      ) : (
        !parentMatches && (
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
    console.error("[lg-datastore] view crashed", error, info.componentStack)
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
