import type { ReactNode } from "react"

/** the title of a page below the homepage */
export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="page-head">
      <h1 className="signage page-title text-balance">{title}</h1>
      {children && (
        <div className="section-lede mt-6 max-w-2xl text-lg text-pretty">{children}</div>
      )}
    </header>
  )
}
