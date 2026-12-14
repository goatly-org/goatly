import * as React from "react"

export function Callout({ children }: { children: React.ReactNode }) {
  return <aside className="callout">{children}</aside>
}
