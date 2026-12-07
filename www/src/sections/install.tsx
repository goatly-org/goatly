import type { CSSProperties } from "react"
import { CountUp } from "../components/count-up"
import { GITHUB, link } from "../components/layout"
import { container, nth, SectionHead } from "../components/section"

// docs/benchmarks.md#install-size: a fresh npm install with React 18 and npm audit on 7 December
// 2026, of Gatsby 5.16.1 and goatly 0.3.1
const MEASURED = { gatsby: "5.16.1", goatly: "0.3.1", on: "7 December 2026" }
const GATSBY = { packages: 1343, megabytes: 442, vulnerabilities: 64 }
const GOATLY = { packages: 50, megabytes: 53, vulnerabilities: 0 }

// One dot per package, 50 in a row: goatly's packages are the first row, Gatsby's fill 26 rows
// and 43 dots of the next one.
const COLUMNS = GOATLY.packages
const FULL_ROWS = Math.floor(GATSBY.packages / COLUMNS)
const REST = GATSBY.packages % COLUMNS
const ROWS = FULL_ROWS + (REST ? 1 : 0)
const PITCH = 10

function PackageDots() {
  return (
    <svg
      viewBox={`0 0 ${COLUMNS * PITCH} ${ROWS * PITCH}`}
      className="package-dots mt-8 w-full"
      role="img"
      aria-label={`One dot per installed package: ${GATSBY.packages.toLocaleString("en-US")} with Gatsby, ${GOATLY.packages} with goatly.`}
    >
      <defs>
        {["old", "new"].map((kind) => (
          <pattern
            key={kind}
            id={`package-dot-${kind}`}
            width={PITCH}
            height={PITCH}
            patternUnits="userSpaceOnUse"
          >
            <circle className={`dot-${kind}`} cx={PITCH / 2} cy={PITCH / 2} r="3.1" />
          </pattern>
        ))}
      </defs>
      {Array.from({ length: ROWS }, (_, row) => (
        <rect
          key={row}
          className={row === 0 ? "row-first" : "row-rest"}
          style={{ "--row": row } as CSSProperties}
          y={row * PITCH}
          width={(row < FULL_ROWS ? COLUMNS : REST) * PITCH}
          height={PITCH}
          fill="url(#package-dot-old)"
        />
      ))}
      <rect
        className="row-goatly"
        width={COLUMNS * PITCH}
        height={PITCH}
        fill="url(#package-dot-new)"
      />
    </svg>
  )
}

/** two circles whose areas are the install sizes */
function SizeCircles() {
  const outer = 54
  const inner = outer * Math.sqrt(GOATLY.megabytes / GATSBY.megabytes)
  return (
    <svg viewBox="0 0 120 120" className="size-circles w-24 shrink-0" aria-hidden="true">
      <circle className="circle-gatsby" cx="60" cy="60" r={outer} />
      <circle
        className="circle-goatly"
        cx="60"
        cy={60 + outer - inner}
        r={inner}
        style={{ "--grow": outer / inner } as CSSProperties}
      />
    </svg>
  )
}

function Shield() {
  return (
    <svg viewBox="0 0 120 120" className="shield w-24 shrink-0" aria-hidden="true">
      <path
        className="shield-body"
        d="M60 8 L104 24 V58 C104 84 86 104 60 112 C34 104 16 84 16 58 V24 Z"
      />
      <path className="shield-check" pathLength="1" d="M40 60 L54 74 L82 44" />
    </svg>
  )
}

export function InstallSection() {
  return (
    <section className={`${container} py-24 md:py-40`}>
      <SectionHead title="Travel light." />
      <div className="grid gap-5 md:grid-cols-3">
        <div data-reveal="" className="panel rise p-6 md:col-span-2 md:row-span-2 md:p-10">
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
            <p className="flex items-baseline gap-3">
              <CountUp
                from={GATSBY.packages}
                to={GOATLY.packages}
                duration={2200}
                delay={500}
                className="stat-number text-hat"
              />
              <span className="text-lg font-bold">packages</span>
            </p>
            <ul className="flex gap-5 text-sm text-cream/70">
              <li className="flex items-center gap-2">
                <span className="size-2.5 rounded-full bg-hat" />
                goatly {GOATLY.packages}
              </li>
              <li className="flex items-center gap-2">
                <span className="size-2.5 rounded-full bg-cream/40" />
                Gatsby {GATSBY.packages.toLocaleString("en-US")}
              </li>
            </ul>
          </div>
          <PackageDots />
        </div>

        <div
          data-reveal=""
          className="card rise flex items-center justify-between gap-4"
          style={nth(1)}
        >
          <p>
            <span className="flex items-baseline gap-2">
              <CountUp
                from={GATSBY.megabytes}
                to={GOATLY.megabytes}
                delay={300}
                className="stat-number"
              />
              <span className="text-lg font-bold">MB</span>
            </span>
            <span className="stat-label">on disk</span>
            <span className="stat-note">Gatsby: {GATSBY.megabytes} MB</span>
          </p>
          <SizeCircles />
        </div>

        <div
          data-reveal=""
          className="card rise flex items-center justify-between gap-4"
          style={nth(2)}
        >
          <p>
            <CountUp
              from={GATSBY.vulnerabilities}
              to={GOATLY.vulnerabilities}
              delay={300}
              className="stat-number"
            />
            <span className="stat-label">vulnerabilities</span>
            <span className="stat-note">Gatsby: {GATSBY.vulnerabilities}</span>
          </p>
          <Shield />
        </div>
      </div>
      <p className="footnote">
        A fresh <code>npm install</code> with React 18 and <code>npm audit</code> on {MEASURED.on}:
        goatly {MEASURED.goatly} and Gatsby {MEASURED.gatsby}.{" "}
        <a href={`${GITHUB}/blob/develop/docs/benchmarks.md#install-size`} className={link}>
          How it was measured
        </a>
      </p>
    </section>
  )
}
