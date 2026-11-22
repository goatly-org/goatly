import { useEffect, useId, useRef, useState } from "react"
import type { NodeStatus, NodesQuery, Summary } from "../protocol"
import { MAX_PAGE, RPC } from "../protocol"
import { usePanel } from "./context"
import { bytes, num, shortDigest } from "./format"
import { useQuery, type Query } from "./hooks"
import { errorCode } from "./rpc"
import { offlineSource } from "./source"
import {
  navigate,
  nodeHref,
  nodesHref,
  rememberNodesHref,
  searchHref,
  type NodesParams,
} from "./router"
import { Badge, ErrorNotice, Loading, Mono, Notice, rowClick } from "./ui"

const LIMITS = [50, 100, 200, MAX_PAGE]

export function NodesView({ params, summary }: { params: NodesParams; summary: Query<Summary> }) {
  const { call, tick } = usePanel()
  const ids = useId()
  const inspectable = summary.data?.inspectable ?? false
  // a store opened from disk has nothing pending: no status filter or column
  const statuses = inspectable && !offlineSource(summary.data)
  const limit = Math.min(Math.max(params.limit, 1), MAX_PAGE)
  const query: NodesQuery = {
    type: params.type || undefined,
    search: params.q || undefined,
    status: statuses ? params.status : "all",
    offset: params.offset,
    limit,
  }
  rememberNodesHref(nodesHref(params))
  const page = useQuery(JSON.stringify(query), () => call(RPC.nodes, query), tick, true)

  // the search box: typing updates the hash after a pause (without history entries)
  const [search, setSearch] = useState(params.q)
  const sent = useRef(params.q)
  useEffect(() => {
    // back/forward or a link changed the hash
    if (params.q !== sent.current) {
      sent.current = params.q
      setSearch(params.q)
    }
  }, [params.q])
  useEffect(() => {
    if (search === sent.current) return
    const timer = setTimeout(() => {
      // a control may have navigated meanwhile (and sent the search): the route of now, not of then
      if (search === sent.current) return
      const href = searchHref(location.hash, search)
      if (href === null) return
      sent.current = search
      navigate(href, true)
    }, 300)
    return () => clearTimeout(timer)
  }, [search])

  // another control sends a pending search along (a new search starts at the first row)
  const go = (next: Partial<NodesParams>, replace = false) => {
    const pending = search !== sent.current
    sent.current = search
    navigate(
      nodesHref({ ...params, offset: 0, ...next, q: search, ...(pending ? { offset: 0 } : {}) }),
      replace,
    )
  }

  const types = summary.data?.types ?? []
  const unsupported =
    summary.data?.canListNodes === false || errorCode(page.error) === "UNSUPPORTED"
  const data = page.data

  return (
    <div className="stack">
      <form className="toolbar" role="search" onSubmit={(event) => event.preventDefault()}>
        <label htmlFor={`${ids}-type`}>Type</label>
        <select
          id={`${ids}-type`}
          value={params.type}
          onChange={(event) => go({ type: event.target.value })}
        >
          <option value="">All types</option>
          {params.type && !types.some((row) => row.type === params.type) && (
            <option value={params.type}>{params.type} (none)</option>
          )}
          {types.map((row) => (
            <option key={row.type} value={row.type}>
              {row.type} ({num(row.count)})
            </option>
          ))}
        </select>
        <label htmlFor={`${ids}-q`}>Id</label>
        <input
          id={`${ids}-q`}
          type="search"
          className="mono search"
          placeholder="contains…"
          spellCheck={false}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {statuses && (
          <>
            <label htmlFor={`${ids}-status`}>Status</label>
            <select
              id={`${ids}-status`}
              value={params.status}
              onChange={(event) => go({ status: event.target.value as NodeStatus })}
            >
              <option value="all">All</option>
              <option value="pending">Pending</option>
              <option value="written">Written</option>
            </select>
          </>
        )}
        <label htmlFor={`${ids}-limit`}>Rows</label>
        <select
          id={`${ids}-limit`}
          value={limit}
          onChange={(event) => go({ limit: Number(event.target.value), offset: params.offset })}
        >
          {LIMITS.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
        {page.loading && data && <span className="muted">updating…</span>}
      </form>

      {unsupported ? (
        <Notice tone="info">
          This store cannot list node ids (it has no <code>getNodeIdsByType</code>).
        </Notice>
      ) : !data ? (
        page.error ? (
          <ErrorNotice error={page.error} what="nodes" />
        ) : (
          <Loading what="nodes" />
        )
      ) : (
        <>
          {page.error !== undefined && <ErrorNotice error={page.error} what="nodes" />}
          <Pager
            offset={data.offset}
            limit={data.limit}
            total={data.total}
            shown={data.rows.length}
            onOffset={(offset) => go({ offset })}
          />
          {data.rows.length === 0 ? (
            <p className="muted">
              {data.total === 0 ? (
                "No matching nodes."
              ) : (
                <>
                  No rows on this page.{" "}
                  <button type="button" className="link" onClick={() => go({ offset: 0 })}>
                    First page
                  </button>
                </>
              )}
            </p>
          ) : (
            <div className={`table-wrap${page.stale ? " is-stale" : ""}`}>
              <table className="rows-link nodes">
                <thead>
                  <tr>
                    <th>Id</th>
                    <th>Type</th>
                    <th>Parent</th>
                    <th>Digest</th>
                    {inspectable && (
                      <>
                        <th className="num">Offset</th>
                        <th className="num">Size</th>
                        {statuses && <th>Status</th>}
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => {
                    const href = nodeHref(row.id)
                    return (
                      <tr key={row.id} onClick={(event) => rowClick(event, href)}>
                        <td className="cell-id">
                          <a className="mono" href={href} title={row.id}>
                            {row.id}
                          </a>
                        </td>
                        <td>
                          {row.type === null ? (
                            <span className="muted">–</span>
                          ) : (
                            <a
                              href={nodesHref({ type: row.type })}
                              title={`only ${row.type} nodes`}
                            >
                              {row.type}
                            </a>
                          )}
                        </td>
                        <td className="cell-id">
                          {row.parent === null ? (
                            <span className="muted">–</span>
                          ) : (
                            <a className="mono" href={nodeHref(row.parent)} title={row.parent}>
                              {row.parent}
                            </a>
                          )}
                        </td>
                        <td>
                          <Mono title={row.digest ?? undefined}>{shortDigest(row.digest)}</Mono>
                        </td>
                        {inspectable && (
                          <>
                            <td className="num mono">
                              {row.offset === null ? "–" : num(row.offset)}
                            </td>
                            <td
                              className="num"
                              title={row.size === null ? undefined : `${num(row.size)} bytes`}
                            >
                              {bytes(row.size)}
                            </td>
                            {statuses && (
                              <td>
                                {row.pending ? (
                                  <Badge tone="warn" title="a newer version waits in memory">
                                    pending
                                  </Badge>
                                ) : (
                                  <span className="muted">written</span>
                                )}
                              </td>
                            )}
                          </>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          {data.rows.length > 20 && (
            <Pager
              offset={data.offset}
              limit={data.limit}
              total={data.total}
              shown={data.rows.length}
              onOffset={(offset) => go({ offset })}
            />
          )}
        </>
      )}
    </div>
  )
}

function Pager({
  offset,
  limit,
  total,
  shown,
  onOffset,
}: {
  offset: number
  limit: number
  total: number
  shown: number
  onOffset: (offset: number) => void
}) {
  const last = total > 0 ? Math.floor((total - 1) / limit) * limit : 0
  return (
    <nav className="pager" aria-label="Pages">
      <span className="muted">
        {shown === 0 ? "0" : `${num(offset + 1)}–${num(offset + shown)}`} of {num(total)}
      </span>
      <button type="button" disabled={offset === 0} onClick={() => onOffset(0)}>
        First
      </button>
      <button
        type="button"
        disabled={offset === 0}
        onClick={() => onOffset(Math.max(0, offset - limit))}
      >
        Previous
      </button>
      <button
        type="button"
        disabled={offset + limit >= total}
        onClick={() => onOffset(offset + limit)}
      >
        Next
      </button>
      <button type="button" disabled={offset >= last} onClick={() => onOffset(last)}>
        Last
      </button>
    </nav>
  )
}
