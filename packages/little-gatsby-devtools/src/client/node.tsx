import { useState } from "react"
import type { NodeDetail, RecordInfo } from "../protocol"
import { RPC } from "../protocol"
import { usePanel } from "./context"
import { bytes, num } from "./format"
import { useQuery } from "./hooks"
import { errorMessage } from "./rpc"
import { lastNodesHref, nodesHref } from "./router"
import {
  Badge,
  Dash,
  ErrorNotice,
  Field,
  Fields,
  Loading,
  Mono,
  NodeLink,
  Notice,
  PendingBadge,
  Section,
} from "./ui"
import { ValueTree } from "./value"

export function NodeDetailView({ id }: { id: string }) {
  const { call, tick } = usePanel()
  const query = useQuery(id, () => call(RPC.node, { id }), tick)
  const detail = query.data

  if (detail === undefined) {
    return query.error ? (
      <ErrorNotice error={query.error} what="the node" />
    ) : (
      <Loading what="the node" />
    )
  }
  if (detail === null) {
    return (
      <div className="stack">
        <Back />
        <Notice tone="warn">
          <p>
            <strong>Not found:</strong> there is no node with the id <Mono>{id}</Mono> in the store.
            It may have been deleted.
          </p>
          <p>
            <a href={nodesHref({ q: id })}>Search for similar ids</a>
          </p>
        </Notice>
      </div>
    )
  }
  return <Detail detail={detail} refreshError={query.error} />
}

function Back() {
  return (
    <p className="back">
      <a href={lastNodesHref()}>← Nodes</a>
    </p>
  )
}

function Detail({ detail, refreshError }: { detail: NodeDetail; refreshError: unknown }) {
  const digestMismatch =
    detail.digest !== null &&
    detail.contentDigest !== null &&
    detail.digest !== detail.contentDigest
  return (
    <div className="stack">
      <Back />
      {refreshError !== undefined && <ErrorNotice error={refreshError} what="the latest version" />}
      <header className="node-head">
        <h1 className="mono node-id">{detail.id}</h1>
        <CopyJson id={detail.id} />
      </header>
      <div className="columns">
        <Section title="Identity">
          <Fields>
            <Field label="Type">
              {detail.type === null ? (
                <Dash />
              ) : (
                <a href={nodesHref({ type: detail.type })}>{detail.type}</a>
              )}
            </Field>
            <Field label="Owner">{detail.owner ?? <Dash />}</Field>
            <Field label="Digest">
              <Mono>{detail.digest ?? "–"}</Mono>
            </Field>
            <Field label="Content digest">
              <Mono>{detail.contentDigest ?? "–"}</Mono>{" "}
              {digestMismatch && (
                <Badge tone="bad" title="the store's index and the value disagree">
                  mismatch
                </Badge>
              )}
            </Field>
            <Field label="Parent">
              {detail.parent ? (
                <NodeLink {...detail.parent} />
              ) : (
                <span className="muted">none</span>
              )}
            </Field>
          </Fields>
        </Section>
        {detail.record && <Record record={detail.record} />}
      </div>
      <Children detail={detail} />
      <Section title="Value">
        <ValueTree
          id={detail.id}
          revision={detail.revision}
          value={detail.value}
          resetKey={detail.revision}
        />
      </Section>
    </div>
  )
}

function Record({ record }: { record: RecordInfo }) {
  const header = record.header
  return (
    <Section title="Record">
      <Fields>
        <Field label="Status">
          {record.pending ? <PendingBadge /> : <Badge tone="good">written</Badge>}
        </Field>
        <Field label="Offset">
          {record.offset === null ? (
            <span className="muted">not written yet</span>
          ) : (
            <Mono>{num(record.offset)}</Mono>
          )}
        </Field>
        <Field label="Size">
          {record.size === null ? (
            <Dash />
          ) : (
            <span title={`${num(record.size)} bytes`}>{bytes(record.size)}</span>
          )}
        </Field>
        <Field label="Type index">
          <Mono>{record.typeIndex ?? "–"}</Mono>
        </Field>
        {header && (
          <>
            <Field label="Data length">
              <Mono>{num(header.dataLength)}</Mono>
            </Field>
            <Field label="Id length">
              <Mono>{num(header.idLength)}</Mono>
            </Field>
            <Field label="Parent length">
              <Mono>{num(header.parentLength)}</Mono>
            </Field>
            <Field label="Digest length">
              <Mono>{num(header.digestLength)}</Mono>
            </Field>
            {header.typeIndex !== record.typeIndex && (
              <Field label="Header type index">
                <Mono>{header.typeIndex}</Mono>
              </Field>
            )}
          </>
        )}
      </Fields>
      {record.pending && record.offset !== null && (
        <p className="muted small">The record at this offset is the last written version.</p>
      )}
    </Section>
  )
}

function Children({ detail }: { detail: NodeDetail }) {
  const missing = detail.children.filter((child) => !child.exists).length
  const mismatched = detail.children.filter((child) => child.exists && !child.parentMatches).length
  const title = (
    <>
      Children ({num(detail.childrenTotal)})
      {detail.childrenTotal > detail.children.length && (
        <span className="muted small"> first {num(detail.children.length)} shown</span>
      )}
    </>
  )
  return (
    <Section
      title={title}
      aside={
        <span className="marks">
          {missing > 0 && <Badge tone="bad">{num(missing)} missing</Badge>}
          {mismatched > 0 && <Badge tone="warn">{num(mismatched)} parent mismatch</Badge>}
        </span>
      }
    >
      {detail.children.length === 0 ? (
        <p className="muted">No children.</p>
      ) : (
        <ul className="children">
          {detail.children.map((child, i) => (
            <li key={`${i}:${child.id}`}>
              <NodeLink {...child} />
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

type CopyState =
  | { name: "idle" }
  | { name: "busy" }
  | { name: "done"; truncated: boolean }
  | { name: "failed"; message: string; json?: string }

function CopyJson({ id }: { id: string }) {
  const { call } = usePanel()
  const [state, setState] = useState<CopyState>({ name: "idle" })
  const copy = async () => {
    setState({ name: "busy" })
    let json: string | undefined
    try {
      const result = await call(RPC.nodeJson, { id })
      if (!result) {
        setState({ name: "failed", message: "The node no longer exists." })
        return
      }
      json = result.json
      await navigator.clipboard.writeText(json)
      setState({ name: "done", truncated: result.truncated })
    } catch (error) {
      setState({ name: "failed", message: errorMessage(error), json })
    }
  }
  return (
    <div className="copy">
      <button type="button" onClick={copy} disabled={state.name === "busy"}>
        {state.name === "busy" ? "Copying…" : "Copy JSON"}
      </button>
      <span role="status" className="small">
        {state.name === "done" &&
          (state.truncated ? (
            <Badge tone="warn" title="the JSON was cut at 5 MiB">
              copied, truncated
            </Badge>
          ) : (
            <span className="muted">copied</span>
          ))}
        {state.name === "failed" && (
          <>
            <span className="verror">Copy failed: {state.message}</span>{" "}
            {state.json !== undefined && (
              <button type="button" className="link" onClick={() => download(id, state.json!)}>
                download instead
              </button>
            )}
          </>
        )}
      </span>
    </div>
  )
}

function download(id: string, json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }))
  const link = document.createElement("a")
  link.href = url
  link.download = `${id.replace(/[^\w.-]+/g, "_").slice(0, 100) || "node"}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
