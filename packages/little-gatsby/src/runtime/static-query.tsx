import { createContext, useContext, type ReactNode } from "react"

export interface StaticQueryDataModule {
  /** hash of the query (Gatsby compatible) */
  hash: string
  data: any
}

const NO_RESULTS: Record<string, { data: any }> = Object.freeze({})

/**
 * Results of uncompiled (string/number id) static queries, Gatsby compatible – e.g. provided by
 * tests or mocks. Not provided by the runtime: compiled queries carry their data (see
 * `useStaticQuery`), and the stable default keeps `React.memo` consumers from re-rendering.
 */
export const StaticQueryContext = createContext(NO_RESULTS)
StaticQueryContext.displayName = "StaticQueryContext"

/** SSR only: collects the static query hashes used while rendering a page (null in the browser) */
export const StaticQueryUsageContext = createContext<Set<string> | null>(null)
StaticQueryUsageContext.displayName = "StaticQueryUsageContext"

function isDataModule(q: unknown): q is StaticQueryDataModule {
  return !!q && typeof q === "object" && "data" in (q as any) && "hash" in (q as any)
}

/**
 * `graphql` tag. little-gatsby compiles all `graphql` tags at build time, so calling it at runtime
 * means the query was not processed (e.g. the file was not transformed).
 */
export function graphql(..._args: unknown[]): never {
  throw new Error(
    "It appears like Gatsby is misconfigured. Gatsby related `graphql` calls are supposed to only be evaluated at compile time, and then compiled away. Unfortunately, something went wrong and the query was left in the compiled code.",
  )
}

export function useStaticQuery<TData = any>(query: unknown): TData {
  const usage = useContext(StaticQueryUsageContext)
  const context = useContext(StaticQueryContext)
  if (isDataModule(query)) {
    usage?.add(query.hash)
    return query.data as TData
  }
  if (typeof query === "string" || typeof query === "number") {
    const entry = context[String(query)]
    if (entry) {
      usage?.add(String(query))
      return entry.data as TData
    }
    throw new Error(
      `The result of this StaticQuery could not be fetched.\n\nThis is likely a bug in little-gatsby and if refreshing the page does not fix it, please open an issue.`,
    )
  }
  throw new Error(
    `useStaticQuery was called without a compiled query. Make sure the \`graphql\` tag is imported from "gatsby" and used inline: useStaticQuery(graphql\`...\`)`,
  )
}

export interface StaticQueryProps<T = any> {
  query: unknown
  render?: (data: T) => ReactNode
  children?: (data: T) => ReactNode
}

export function StaticQuery<T = any>(props: StaticQueryProps<T>) {
  const data = useStaticQuery<T>(props.query)
  const render = props.render ?? props.children
  return <>{render ? render(data) : null}</>
}
