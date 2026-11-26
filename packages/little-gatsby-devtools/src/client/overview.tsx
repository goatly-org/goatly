import type { LogFileSummary, SourceInfo, Summary } from "../protocol"
import type { Query } from "./hooks"
import { bytes, num, percent, time } from "./format"
import { nodesHref } from "./router"
import { Badge, ErrorNotice, Field, Notice, Pending, Section, Table, rowClick } from "./ui"

export function OverviewView({ summary: { data, error } }: { summary: Query<Summary> }) {
  if (!data) return <Pending error={error} what="the store summary" />
  // opened from disk: the persisted state, nothing pending, no live cache worth showing
  const offline = data.source.mode === "offline" ? data.source : null
  const cards = [
    ["Store", data.store],
    ["Nodes", num(data.nodes)],
    ["Types", num(data.types.length)],
    ["Max counter", num(data.maxCounter)],
  ]
  return (
    <div className="stack">
      {error !== undefined && <ErrorNotice error={error} what="the latest summary" />}
      {offline && <OfflineNote source={offline} />}
      <div className="cards">
        {cards.map(([label, value]) => (
          <div key={label} className="card">
            <div className="label">{label}</div>
            <div className="value">{value}</div>
          </div>
        ))}
      </div>
      {data.logfile ? (
        <LogFile logfile={data.logfile} offline={offline !== null} />
      ) : (
        <Notice>
          The <strong>{data.store}</strong> store has no records view: record offsets, bytes,
          garbage and pending writes are shown for the logfile store only.
        </Notice>
      )}
      <Types summary={data} />
    </div>
  )
}

function OfflineNote({ source }: { source: Extract<SourceInfo, { mode: "offline" }> }) {
  return (
    <Notice tone="warn">
      <p>
        <strong>Offline:</strong>{" "}
        <code title={`opened ${time(source.openedAt)}`}>{source.input}</code>, opened read-only, as
        last saved (the persisted state).
        {source.writerVersion !== null && (
          <>
            {" "}
            Writer: little-gatsby <code>{source.writerVersion}</code>.
          </>
        )}
      </p>
      {!!source.unpersistedBytes && (
        <p>
          {bytes(source.unpersistedBytes)} past the persisted length: a run wrote without persisting
          (crashed or still running); they are not shown.
        </p>
      )}
      {source.buildPersisted === false && (
        <p>Last saved by develop or by a build that did not finish (not by a completed build).</p>
      )}
      {source.notes.map((note, index) => (
        <p key={index}>{note}</p>
      ))}
    </Notice>
  )
}

/** a part of the data file: a swatch, its size and its share */
function Part(props: { label: string; size: number; share?: number; swatch?: string }) {
  return (
    <span>
      {props.swatch && (
        <>
          <i className={`swatch ${props.swatch}`} />{" "}
        </>
      )}
      {props.label} <strong title={`${num(props.size)} bytes`}>{bytes(props.size)}</strong>
      {props.share !== undefined && <span className="muted"> {percent(props.share)}</span>}
    </span>
  )
}

function LogFile({ logfile, offline }: { logfile: LogFileSummary; offline: boolean }) {
  const live = logfile.fileEnd > 0 ? logfile.liveBytes / logfile.fileEnd : 0
  const structuresShare = logfile.maxStructures > 0 ? logfile.structures / logfile.maxStructures : 0
  return (
    <>
      <Section title={logfile.segmented ? "Segment files" : "Data file"}>
        <div
          className="bar"
          role="img"
          aria-label={`${percent(live)} live, ${percent(logfile.garbageShare)} garbage`}
        >
          <span className="live-bytes" style={{ width: `${live * 100}%` }} />
          <span className="garbage" style={{ width: `${logfile.garbageShare * 100}%` }} />
        </div>
        <div className="row legend">
          <Part swatch="live-bytes" label="Live" size={logfile.liveBytes} share={live} />
          <Part
            swatch="garbage"
            label="Garbage"
            size={logfile.garbage}
            share={logfile.garbageShare}
          />
          <Part
            label={logfile.segmented ? "Total" : offline ? "Persisted" : "Written"}
            size={logfile.fileEnd}
          />
        </div>
        <dl className="fields">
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
          {logfile.segmented ? (
            <Field label="Segments">
              {num(logfile.segments.length)}{" "}
              <span
                className="muted small"
                title='the "partitioned" cache layout: each run writes new segment files, earlier ones are never changed'
              >
                segmented store
              </span>
            </Field>
          ) : (
            <Field label="Data id">
              <code>{logfile.dataId ?? "–"}</code>
            </Field>
          )}
          <Field label="Snapshot id">
            <code>{logfile.snapshotId ?? "–"}</code>
          </Field>
          <Field label="Directory">
            <code>{logfile.dir}</code>
          </Field>
        </dl>
      </Section>
      <Section title="Files">
        <Notice>
          {offline
            ? "The index files describe the persisted state, which this panel shows; records past the persisted length are not read."
            : "Develop persists on exit: the index files on disk describe the last persisted state; this panel shows the live store."}
        </Notice>
        {logfile.files.length === 0 ? (
          <p className="muted">The store directory does not exist yet.</p>
        ) : (
          <Table
            head={
              <>
                <th>Name</th>
                <th>Role</th>
                <th className="num">Size</th>
              </>
            }
          >
            {logfile.files.map((file) => (
              <tr key={file.name}>
                <td>
                  <code>{file.name}</code>
                </td>
                <td>{file.role}</td>
                <td className="num" title={`${num(file.size)} bytes`}>
                  {bytes(file.size)}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  )
}

function Types({ summary: { types } }: { summary: Summary }) {
  const showIndex = types.some((row) => row.typeIndex !== null)
  return (
    <Section title={`Types (${num(types.length)})`}>
      {types.length === 0 ? (
        <p className="muted">No nodes yet.</p>
      ) : (
        <Table
          link
          head={
            <>
              <th>Type</th>
              <th className="num">Count</th>
              {showIndex && <th className="num">Type index</th>}
            </>
          }
        >
          {types.map((row) => {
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
        </Table>
      )}
    </Section>
  )
}
