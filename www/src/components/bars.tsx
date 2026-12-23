import type { CSSProperties, ReactNode } from "react"

export interface Bar {
  /** what the bar is about: Gatsby is grey, goatly yellow */
  series: "gatsby" | "goatly"
  name: string
  value: number
  /** to the right of the bar */
  note?: string
}

export const times = (value: number) => `${value.toFixed(1)}×`

/** a chart or a table with its title, on a card */
export function Figure({
  title,
  children,
  note,
}: {
  title: string
  children: ReactNode
  note?: ReactNode
}) {
  return (
    <figure className="card chart">
      <figcaption>{title}</figcaption>
      {children}
      {note && <p className="chart-note">{note}</p>}
    </figure>
  )
}

/**
 * Bars that share one scale, in groups. The names and the values stand next
 * to the bars, so the chart can be read without its colours, and by screen readers.
 */
export function Bars({
  groups,
  format,
}: {
  groups: Array<{ name?: string; note?: string; bars: Bar[] }>
  format: (value: number) => string
}) {
  const max = Math.max(...groups.flatMap((group) => group.bars.map((bar) => bar.value)))
  return (
    <ul className="bars">
      {groups.map((group, index) => (
        <li key={index}>
          {group.name && (
            <p className="bars-group">
              <strong>{group.name}</strong>
              {group.note && <span>{group.note}</span>}
            </p>
          )}
          <ul>
            {group.bars.map((bar) => (
              <li key={bar.name} className="bar" data-series={bar.series}>
                <span className="bar-name">{bar.name}</span>
                <span className="bar-track">
                  {bar.value > 0 && (
                    <span
                      className="bar-fill"
                      style={{ "--share": bar.value / max } as CSSProperties}
                      aria-hidden="true"
                    />
                  )}
                  <span className="bar-value">{format(bar.value)}</span>
                </span>
                {bar.note && <span className="bar-note">{bar.note}</span>}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  )
}

/** a row per site: goatly's time as a share of Gatsby's, which is the full width */
export function ShareTable({
  rows,
}: {
  rows: Array<{ name: string; url: string; pages: number; gatsby: number; goatly: number }>
}) {
  const seconds = (value: number) => `${value < 10 ? value.toFixed(1) : Math.round(value)} s`
  return (
    <div className="table-scroll">
      <table className="share-table">
        <thead>
          <tr>
            <th scope="col">Site</th>
            <th scope="col">Pages</th>
            <th scope="col">Gatsby</th>
            <th scope="col">goatly</th>
            <th scope="col">goatly’s time as a share of Gatsby’s</th>
            <th scope="col">Faster</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name}>
              <th scope="row">
                <a href={row.url}>{row.name}</a>
              </th>
              <td data-label="pages">{row.pages.toLocaleString("en-US")}</td>
              <td data-label="Gatsby">{seconds(row.gatsby)}</td>
              <td data-label="goatly">{seconds(row.goatly)}</td>
              <td>
                <span
                  className="share"
                  style={{ "--share": row.goatly / row.gatsby } as CSSProperties}
                  title={`${Math.round((row.goatly / row.gatsby) * 100)}% of Gatsby’s time`}
                />
              </td>
              <td>{times(row.gatsby / row.goatly)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
