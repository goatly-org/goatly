import type { FileRow, LogFileSummary, Summary } from "../protocol"
import type { Query } from "./hooks"
import { bytes, num, percent, time } from "./format"
import { nodesHref } from "./router"
import { offlineLines, offlineSource, type OfflineSource } from "./source"
import { Badge, ErrorNotice, Field, Fields, Loading, Mono, Notice, Section, rowClick } from "./ui"

export function OverviewView({ summary }: { summary: Query<Summary> }) {
  const { data, error } = summary
  if (!data)
    return error ? (
      <ErrorNotice error={error} what="the store summary" />
    ) : (
      <Loading what="the store" />
    )
  // opened from disk: the persisted state, nothing pending, no live cache worth showing
  const offline = offlineSource(data)
  return (
    <div className="stack">
      {error !== undefined && <ErrorNotice error={error} what="the latest summary" />}
      {offline && <OfflineNote source={offline} />}
      <div className="cards">
        <Card label="Store" value={data.store} />
        <Card label="Nodes" value={num(data.nodes)} />
        <Card label="Types" value={num(data.types.length)} />
        <Card label="Max counter" value={num(data.maxCounter)} />
        {data.logfile && !offline && (
          <>
            <Card label="Pending writes" value={num(data.logfile.pendingWrites)} />
            <Card label="Changed since persist" value={num(data.logfile.changed)} />
          </>
        )}
      </div>
      {data.logfile ? (
        <LogFile logfile={data.logfile} offline={offline !== null} />
      ) : (
        <Notice tone="info">
          The <strong>{data.store}</strong> store has no records view: record offsets, bytes,
          garbage and pending writes are shown for the logfile store only.
        </Notice>
      )}
      <Types summary={data} />
    </div>
  )
}

function Card({ label, value }: { label: string; value: string }) {
  return (
    <div className="card">
      <div className="card-label">{label}</div>
      <div className="card-value">{value}</div>
    </div>
  )
}

function OfflineNote({ source }: { source: OfflineSource }) {
  return (
    <Notice tone="warn">
      <p>
        <strong>Offline:</strong>{" "}
        <Mono title={`opened ${time(source.openedAt)}`}>{source.input}</Mono>, opened read-only, as
        saved by the build (the persisted state).
        {source.writerVersion !== null && (
          <>
            {" "}
            Writer: little-gatsby <Mono>{source.writerVersion}</Mono>.
          </>
        )}
      </p>
      {offlineLines(source).map((line, index) => (
        <p key={index}>{line}</p>
      ))}
    </Notice>
  )
}

function LogFile({ logfile, offline }: { logfile: LogFileSummary; offline: boolean }) {
  const live = logfile.fileEnd > 0 ? logfile.liveBytes / logfile.fileEnd : 0
  const structuresShare = logfile.maxStructures > 0 ? logfile.structures / logfile.maxStructures : 0
  return (
    <>
      <Section title="Data file">
        <div className="bytes">
          <div
            className="bar"
            role="img"
            aria-label={`${percent(live)} live, ${percent(logfile.garbageShare)} garbage`}
          >
            <span className="bar-live" style={{ width: `${live * 100}%` }} />
            <span className="bar-garbage" style={{ width: `${logfile.garbageShare * 100}%` }} />
          </div>
          <div className="legend">
            <span>
              <i className="swatch swatch-live" /> Live{" "}
              <strong title={`${num(logfile.liveBytes)} bytes`}>{bytes(logfile.liveBytes)}</strong>{" "}
              <span className="muted">{percent(live)}</span>
            </span>
            <span>
              <i className="swatch swatch-garbage" /> Garbage{" "}
              <strong title={`${num(logfile.garbage)} bytes`}>{bytes(logfile.garbage)}</strong>{" "}
              <span className="muted">{percent(logfile.garbageShare)}</span>
            </span>
            <span>
              {offline ? "Persisted" : "Written"}{" "}
              <strong title={`${num(logfile.fileEnd)} bytes`}>{bytes(logfile.fileEnd)}</strong>
            </span>
          </div>
        </div>
        <Fields>
          {!offline && (
            <>
              <Field label="Pending writes">{num(logfile.pendingWrites)}</Field>
              <Field label="Changed since persist">{num(logfile.changed)}</Field>
              <Field label="Dirty">
                {logfile.dirty ? <Badge tone="warn">yes</Badge> : <Badge tone="good">no</Badge>}
              </Field>
            </>
          )}
          <Field label="Log entries">{num(logfile.logEntries)}</Field>
          <Field label="Structures">
            {num(logfile.structures)} of {num(logfile.maxStructures)}{" "}
            {structuresShare >= 0.9 && (
              <Badge tone="warn" title="msgpackr's shared record structures are nearly used up">
                {percent(structuresShare)}
              </Badge>
            )}
          </Field>
          {!offline && (
            <Field label="Cache">
              {num(logfile.cache.size)} of {num(logfile.cache.max)}{" "}
              <span
                className="muted small"
                title="reads fill the cache of decoded nodes without changing the store's version: this figure updates with the next change or Refresh"
              >
                at last refresh
              </span>
            </Field>
          )}
          <Field label="Data id">
            <Mono>{logfile.dataId ?? "–"}</Mono>
          </Field>
          <Field label="Snapshot id">
            <Mono>{logfile.snapshotId ?? "–"}</Mono>
          </Field>
          <Field label="Directory">
            <Mono>{logfile.dir}</Mono>
          </Field>
        </Fields>
      </Section>
      <Section title="Files">
        <Notice tone="info">
          {offline
            ? "The index files describe the persisted state, which this panel shows; records past the persisted length are not read."
            : "Develop persists on exit: the index files on disk describe the last persisted state; this panel shows the live store."}
        </Notice>
        {logfile.files.length === 0 ? (
          <p className="muted">The store directory does not exist yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Role</th>
                  <th className="num">Size</th>
                </tr>
              </thead>
              <tbody>
                {logfile.files.map((file) => (
                  <tr key={file.name}>
                    <td>
                      <Mono>{file.name}</Mono>
                    </td>
                    <td>
                      <RoleBadge role={file.role} />
                    </td>
                    <td className="num" title={`${num(file.size)} bytes`}>
                      {bytes(file.size)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </>
  )
}

const ROLES: Record<FileRow["role"], { tone: "accent" | "neutral" | "warn"; title: string }> = {
  data: { tone: "accent", title: "the data file of the store" },
  "stale-data": {
    tone: "warn",
    title: "another data file (an earlier run's or a compaction's), removed by the next persist",
  },
  index: { tone: "neutral", title: "the persisted index (last persist)" },
  "index-log": { tone: "neutral", title: "the persisted index log (last persist)" },
  temp: { tone: "warn", title: "a temporary file of a snapshot write" },
  other: { tone: "neutral", title: "not a file of the store" },
}

function RoleBadge({ role }: { role: FileRow["role"] }) {
  const { tone, title } = ROLES[role] ?? ROLES.other
  return (
    <Badge tone={tone} title={title}>
      {role}
    </Badge>
  )
}

function Types({ summary }: { summary: Summary }) {
  const showIndex = summary.types.some((row) => row.typeIndex !== null)
  return (
    <Section title={`Types (${num(summary.types.length)})`}>
      {summary.types.length === 0 ? (
        <p className="muted">No nodes yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="rows-link">
            <thead>
              <tr>
                <th>Type</th>
                <th className="num">Count</th>
                {showIndex && <th className="num">Type index</th>}
              </tr>
            </thead>
            <tbody>
              {summary.types.map((row) => {
                const href = nodesHref({ type: row.type })
                return (
                  <tr key={row.type} onClick={(event) => rowClick(event, href)}>
                    <td>
                      <a href={href}>{row.type}</a>
                    </td>
                    <td className="num">{num(row.count)}</td>
                    {showIndex && <td className="num mono">{row.typeIndex ?? "–"}</td>}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}
