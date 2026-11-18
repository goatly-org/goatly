import type { PageProps } from "gatsby"
import { Badge } from "./badge.js"

type Context = { label: string }

export default function Demo({ pageContext }: PageProps<object, Context>) {
  return (
    <main>
      <h1>TS plugin page</h1>
      <Badge label={pageContext.label} />
    </main>
  )
}
