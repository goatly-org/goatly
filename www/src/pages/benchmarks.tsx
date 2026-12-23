import { Link, type HeadFC } from "goatly"
import { Bars, Figure, ShareTable, times, type Bar } from "../components/bars"
import { GITHUB, link } from "../components/layout"
import { PageHead } from "../components/page-head"
import { container } from "../components/section"
import { Seo } from "../components/seo"
import {
  INSTALL,
  MARKDOWN_BUILDS,
  MARKDOWN_MEMORY,
  REAL_SITES,
  type Measured,
} from "../data/benchmarks"

const DASHBOARD = "https://goatly-org.github.io/goatly-monitor/"

const runtimes = ({ gatsby, node, bun }: Measured, compared: string): Bar[] => [
  { series: "gatsby", name: "Gatsby", value: gatsby },
  { series: "goatly", name: "goatly, Node", value: node[0], note: `${times(node[1])} ${compared}` },
  { series: "goatly", name: "goatly, Bun", value: bun[0], note: `${times(bun[1])} ${compared}` },
]

const integer = (value: number) => Math.round(value).toLocaleString("en-US")

const siteRows = (build: "cold" | "warm") =>
  REAL_SITES.map(({ name, url, pages, ...times }) => ({ name, url, pages, ...times[build] }))

export default function BenchmarksPage() {
  return (
    <main className={`${container} benchmarks pt-12 pb-24 md:pt-16`}>
      <PageHead title="Benchmarks">
        <p>
          Build times, memory, and install size of goatly and Gatsby 5.16.1. The setup, more
          measurements, and how to run them yourself are in{" "}
          <Link to="/docs/benchmarks/" className={link}>
            the docs
          </Link>
          .
        </p>
      </PageHead>

      <section aria-labelledby="real-sites">
        <h2 id="real-sites">Open-source Gatsby sites</h2>
        <p>
          Seven sites, built with Gatsby and with goatly 0.5.0 on Node.js, on the same machine with
          4 cores and 16 GB. goatly-monitor builds them again for every release.
        </p>
        <Figure title="Cold build">
          <ShareTable rows={siteRows("cold")} />
        </Figure>
        <Figure title="Warm build, nothing changed">
          <ShareTable rows={siteRows("warm")} />
        </Figure>
        <p>
          The{" "}
          <a href={DASHBOARD} className={link}>
            goatly-monitor dashboard
          </a>{" "}
          also shows the changes that each site needed and the pages that differ from Gatsby’s.{" "}
          <code>gatsby develop</code> passes on five of the seven sites, not yet on PostHog and
          TypeScript. The sites are independent projects, with no connection to goatly.
        </p>
      </section>

      <section aria-labelledby="markdown-site">
        <h2 id="markdown-site">A Markdown site with 21,022 pages</h2>
        <p>
          20,000 posts with gatsby-transformer-remark, plus list and tag pages. The median of 10
          builds with goatly 0.4.0 on a machine with 4 cores and 15 GB.
        </p>
        <Figure title="Build time in seconds">
          <Bars
            groups={MARKDOWN_BUILDS.map((build) => ({ ...build, bars: runtimes(build, "faster") }))}
            format={(value) => `${value.toFixed(1)} s`}
          />
        </Figure>
        <Figure
          title="Peak memory of the cold build in MB"
          note="The memory of all processes together (PSS)."
        >
          <Bars
            groups={[{ bars: runtimes(MARKDOWN_MEMORY, "less") }]}
            format={(value) => `${integer(value)} MB`}
          />
        </Figure>
        <p>
          The same site with 100,000 posts, and with its posts from an API, is in{" "}
          <Link to="/docs/benchmarks/#large-sites-100k-pages" className={link}>
            Large sites
          </Link>{" "}
          and{" "}
          <Link to="/docs/benchmarks/#data-from-an-api" className={link}>
            Data from an API
          </Link>
          .
        </p>
      </section>

      <section aria-labelledby="install-size">
        <h2 id="install-size">Install size</h2>
        <p>
          A fresh <code>npm install</code> with React 18, of Gatsby 5.16.1 and of goatly 0.4.0, on
          13 December 2026.
        </p>
        <div className="grid gap-6 md:grid-cols-3">
          {INSTALL.map((row) => (
            <Figure key={row.name} title={row.name}>
              <Bars
                groups={[
                  {
                    bars: [
                      { series: "gatsby", name: "Gatsby", value: row.gatsby },
                      { series: "goatly", name: "goatly", value: row.goatly },
                    ],
                  },
                ]}
                format={integer}
              />
            </Figure>
          ))}
        </div>
      </section>

      <p className="footnote">
        Other sites and machines will give other numbers. The benchmark sites are in{" "}
        <a href={`${GITHUB}/tree/develop/examples`} className={link}>
          examples/
        </a>
        .
      </p>
    </main>
  )
}

export const Head: HeadFC = ({ location }) => (
  <Seo
    title="Benchmarks | goatly"
    description="Build times, memory, and install size of goatly, compared with Gatsby 5."
    pathname={location.pathname}
  />
)
