import { useEffect, useRef, useState } from "react"
import type { NodeStatus, NodesPage, NodesQuery, Summary } from "../protocol"
import { MAX_PAGE, RPC } from "../protocol"
import { bytes, num, shortDigest } from "./format"
import { usePanel, useQuery, type Query } from "./hooks"
import { errorCode } from "./rpc"
import {
  navigate,
  nodeHref,
  nodesHref,
  rememberNodesHref,
  searchHref,
  type NodesParams,
} from "./router"
import { Dash, ErrorNotice, NodeLink, Notice, Pending, PendingBadge, Table, rowClick } from "./ui"

const LIMITS = [50, 100, 200, MAX_PAGE]

export function NodesView({ params, summary }: { params: NodesParams; summary: Query<Summary> }) {
  const { call, tick } = usePanel()
  const inspectable = summary.data?.inspectable ?? false
  // a store opened from disk has nothing pending: no status filter or column
  const statuses = inspectable && summary.data?.source.mode !== "offline"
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
  const go = (next: Partial<NodesParams>) => {
    const pending = search !== sent.current
    sent.current = search
    navigate(
      nodesHref({ ...params, offset: 0, ...next, q: search, ...(pending ? { offset: 0 } : {}) }),
    )
  }

  const types = summary.data?.types ?? []
  const data = page.data
  const pager = data && <Pager page={data} onOffset={(offset) => go({ offset })} />

  return (
    <div className="stack">
      <form className="row toolbar" role="search" onSubmit={(event) => event.preventDefault()}>
        <label>
          Type
          <select value={params.type} onChange={(event) => go({ type: event.target.value })}>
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
        </label>
        <label>
          Id
          <input
            type="search"
            className="mono"
            placeholder="contains…"
            spellCheck={false}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        {statuses && (
          <label>
            Status
            <select
              value={params.status}
              onChange={(event) => go({ status: event.target.value as NodeStatus })}
            >
              <option value="all">All</option>
              <option value="pending">Pending</option>
              <option value="written">Written</option>
            </select>
          </label>
        )}
        <label>
          Rows
          <select
            value={limit}
            onChange={(event) => go({ limit: Number(event.target.value), offset: params.offset })}
          >
            {LIMITS.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
        {page.loading && data && <span className="muted">updating…</span>}
      </form>

      {summary.data?.canListNodes === false || errorCode(page.error) === "UNSUPPORTED" ? (
        <Notice>
          This store cannot list node ids (it has no <code>getNodeIdsByType</code>).
        </Notice>
      ) : !data ? (
        <Pending error={page.error} what="nodes" />
      ) : (
        <>
          {page.error !== undefined && <ErrorNotice error={page.error} what="nodes" />}
          {pager}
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
            <Table
              link
              stale={page.stale}
              head={
                <>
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
                </>
              }
            >
              {data.rows.map((row) => (
                <tr key={row.id} onClick={(event) => rowClick(event, nodeHref(row.id))}>
                  <td className="id">
                    <NodeLink id={row.id} />
                  </td>
                  <td>
                    {row.type === null ? (
                      <Dash />
                    ) : (
                      <a href={nodesHref({ type: row.type })} title={`only ${row.type} nodes`}>
                        {row.type}
                      </a>
                    )}
                  </td>
                  <td className="id">
                    {row.parent === null ? <Dash /> : <NodeLink id={row.parent} />}
                  </td>
                  <td>
                    <code title={row.digest ?? undefined}>{shortDigest(row.digest)}</code>
                  </td>
                  {inspectable && (
                    <>
                      <td className="num mono">{num(row.offset)}</td>
                      <td
                        className="num"
                        title={row.size === null ? undefined : `${num(row.size)} bytes`}
                      >
                        {bytes(row.size)}
                      </td>
                      {statuses && (
                        <td>
                          {row.pending ? <PendingBadge /> : <span className="muted">written</span>}
                        </td>
                      )}
                    </>
                  )}
                </tr>
              ))}
            </Table>
          )}
          {data.rows.length > 20 && pager}
        </>
      )}
    </div>
  )
}

function Pager({ page, onOffset }: { page: NodesPage; onOffset: (offset: number) => void }) {
  const { offset, limit, total } = page
  const shown = page.rows.length
  const last = total > 0 ? Math.floor((total - 1) / limit) * limit : 0
  const buttons: Array<[label: string, to: number, disabled: boolean]> = [
    ["First", 0, offset === 0],
    ["Previous", Math.max(0, offset - limit), offset === 0],
    ["Next", offset + limit, offset + limit >= total],
    ["Last", last, offset >= last],
  ]
  return (
    <nav className="row pager" aria-label="Pages">
      <span className="muted">
        {shown === 0 ? "0" : `${num(offset + 1)}–${num(offset + shown)}`} of {num(total)}
      </span>
      {buttons.map(([label, to, disabled]) => (
        <button key={label} type="button" disabled={disabled} onClick={() => onOffset(to)}>
          {label}
        </button>
      ))}
    </nav>
  )
}
