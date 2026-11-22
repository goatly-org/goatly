import type { MouseEvent, ReactNode } from "react"
import { errorMessage } from "./rpc"
import { navigate } from "./router"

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

/** a click anywhere on a row follows its link (links and buttons in it handle their own) */
export function rowClick(event: MouseEvent, href: string) {
  const target = event.target as HTMLElement
  if (target.closest("a, button, input, select, label")) return
  if (window.getSelection()?.toString()) return
  navigate(href)
}
