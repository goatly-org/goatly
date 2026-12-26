import {
  INSTALL,
  MARKDOWN_BUILDS,
  MARKDOWN_MEMORY,
  REAL_SITES,
  type Measured,
} from "../data/benchmarks"
import { Bars, Figure, ShareTable, times, type Bar } from "./bars"

const integer = (value: number) => Math.round(value).toLocaleString("en-US")

const runtimes = ({ gatsby, node, bun }: Measured, compared: string): Bar[] => [
  { series: "gatsby", name: "Gatsby", value: gatsby },
  { series: "goatly", name: "goatly, Node", value: node[0], note: `${times(node[1])} ${compared}` },
  { series: "goatly", name: "goatly, Bun", value: bun[0], note: `${times(bun[1])} ${compared}` },
]

/** the build times of the sites of goatly-monitor */
export function RealSites({ title, build }: { title: string; build: "cold" | "warm" }) {
  return (
    <Figure title={title}>
      <ShareTable
        rows={REAL_SITES.map((site) => ({
          name: site.name,
          url: site.url,
          pages: site.pages,
          ...site[build],
        }))}
      />
    </Figure>
  )
}

/** the build times of the Markdown site */
export function MarkdownBuilds({ title }: { title: string }) {
  return (
    <Figure title={title}>
      <Bars
        groups={MARKDOWN_BUILDS.map((build) => ({ ...build, bars: runtimes(build, "faster") }))}
        format={(value) => `${value.toFixed(1)} s`}
      />
    </Figure>
  )
}

/** the peak memory of the Markdown site */
export function MarkdownMemory({ title, note }: { title: string; note: string }) {
  return (
    <Figure title={title} note={note}>
      <Bars
        groups={[{ bars: runtimes(MARKDOWN_MEMORY, "less") }]}
        format={(value) => `${integer(value)} MB`}
      />
    </Figure>
  )
}

const installRows = [
  { name: "Packages", key: "packages" },
  { name: "Size (MB)", key: "megabytes" },
  { name: "npm audit vulnerabilities", key: "vulnerabilities" },
] as const

/** a chart for each number of an install */
export function InstallSize() {
  return (
    <div className="chart-grid">
      {installRows.map(({ name, key }) => (
        <Figure key={key} title={name}>
          <Bars
            groups={[
              {
                bars: [
                  { series: "gatsby", name: "Gatsby", value: INSTALL.gatsby[key] },
                  { series: "goatly", name: "goatly", value: INSTALL.goatly[key] },
                ],
              },
            ]}
            format={integer}
          />
        </Figure>
      ))}
    </div>
  )
}
