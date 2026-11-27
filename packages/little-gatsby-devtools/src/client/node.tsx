import { useState } from "react"
import type { NodeDetail, RecordInfo } from "../protocol"
import { RPC } from "../protocol"
import { bytes, num } from "./format"
import { usePanel, useQuery } from "./hooks"
import { errorMessage } from "./rpc"
import { lastNodesHref, nodesHref } from "./router"
import {
  Badge,
  Dash,
  ErrorNotice,
  Field,
  NodeLink,
  Notice,
  Pending,
  PendingBadge,
  Section,
} from "./ui"
import { ValueTree } from "./value"

export function NodeDetailView({ id }: { id: string }) {
  const { call, tick } = usePanel()
  const { data: detail, error } = useQuery(id, () => call(RPC.node, { id }), tick)
  if (detail === undefined) return <Pending error={error} what="the node" />
  return (
    <div className="stack">
      <p className="small">
        <a href={lastNodesHref()}>← Nodes</a>
      </p>
      {error !== undefined && <ErrorNotice error={error} what="the latest version" />}
      {detail === null ? (
        <Notice tone="warn">
          <p>
            <strong>Not found:</strong> there is no node with the id <code>{id}</code> in the store.
            It may have been deleted.
          </p>
          <p>
            <a href={nodesHref({ q: id })}>Search for similar ids</a>
          </p>
        </Notice>
      ) : (
        <Detail detail={detail} />
      )}
    </div>
  )
}

function Detail({ detail }: { detail: NodeDetail }) {
  const { digest, contentDigest } = detail
  return (
    <>
      <header className="row node-head">
        <h1 className="mono node-id">{detail.id}</h1>
        <CopyJson id={detail.id} />
      </header>
      <div className="columns">
        <Section title="Identity">
          <dl className="fields">
            <Field label="Type">
              {detail.type === null ? (
                <Dash />
              ) : (
                <a href={nodesHref({ type: detail.type })}>{detail.type}</a>
              )}
            </Field>
            <Field label="Owner">{detail.owner ?? <Dash />}</Field>
            <Field label="Digest">
              <code>{digest ?? "–"}</code>
            </Field>
            <Field label="Content digest">
              <code>{contentDigest ?? "–"}</code>{" "}
              {digest !== null && contentDigest !== null && digest !== contentDigest && (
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
          </dl>
        </Section>
        {detail.record && <Record record={detail.record} />}
      </div>
      <Children detail={detail} />
      <Section title="Value">
        <ValueTree id={detail.id} revision={detail.revision} value={detail.value} />
      </Section>
    </>
  )
}

function Record({ record }: { record: RecordInfo }) {
  const { header } = record
  const lengths = header && {
    "Data length": header.dataLength,
    "Id length": header.idLength,
    "Parent length": header.parentLength,
    "Digest length": header.digestLength,
  }
  return (
    <Section title="Record">
      <dl className="fields">
        <Field label="Status">
          {record.pending ? <PendingBadge /> : <Badge tone="good">written</Badge>}
        </Field>
        <Field label="Offset">
          {record.offset === null ? (
            <span className="muted">not written yet</span>
          ) : (
            <code>{num(record.offset)}</code>
          )}
        </Field>
        {/* (a segmented store's offsets are virtual: the file and the offset in it) */}
        {record.file?.startsWith("segment-") && (
          <Field label="File">
            <code>{record.file}</code> at <code>{num(record.fileOffset ?? 0)}</code>
          </Field>
        )}
        <Field label="Size">
          {record.size === null ? (
            <Dash />
          ) : (
            <span title={`${num(record.size)} bytes`}>{bytes(record.size)}</span>
          )}
        </Field>
        <Field label="Type index">
          <code>{record.typeIndex ?? "–"}</code>
        </Field>
        {lengths &&
          Object.entries(lengths).map(([label, value]) => (
            <Field key={label} label={label}>
              <code>{num(value)}</code>
            </Field>
          ))}
        {header && header.typeIndex !== record.typeIndex && (
          <Field label="Header type index">
            <code>{header.typeIndex}</code>
          </Field>
        )}
      </dl>
      {record.pending && record.offset !== null && (
        <p className="muted small">The record at this offset is the last written version.</p>
      )}
    </Section>
  )
}

function Children({ detail: { children, childrenTotal } }: { detail: NodeDetail }) {
  const missing = children.filter((child) => !child.exists).length
  const mismatched = children.filter((child) => child.exists && !child.parentMatches).length
  return (
    <Section
      title={
        <>
          Children ({num(childrenTotal)})
          {childrenTotal > children.length && (
            <span className="muted small"> first {num(children.length)} shown</span>
          )}
        </>
      }
      aside={
        <span className="row">
          {missing > 0 && <Badge tone="bad">{num(missing)} missing</Badge>}
          {mismatched > 0 && <Badge tone="warn">{num(mismatched)} parent mismatch</Badge>}
        </span>
      }
    >
      {children.length === 0 ? (
        <p className="muted">No children.</p>
      ) : (
        <ul className="children">
          {children.map((child, i) => (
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
  | { name: "idle" | "busy" }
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
      if (!result) return setState({ name: "failed", message: "The node no longer exists." })
      json = result.json
      await navigator.clipboard.writeText(json)
      setState({ name: "done", truncated: result.truncated })
    } catch (error) {
      setState({ name: "failed", message: errorMessage(error), json })
    }
  }
  return (
    <div className="row">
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
            <span className="error">Copy failed: {state.message}</span>{" "}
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
