import type { CSSProperties } from "react"
import { CountUp } from "../components/count-up"
import { GITHUB, link } from "../components/layout"
import { Race } from "../components/race"
import { container, nth, SectionHead } from "../components/section"

/** two bars: Gatsby's value as the full width, goatly's as its share of it */
function Meter({ share }: { share: number }) {
  return (
    <span className="meter" aria-hidden="true" style={{ "--share": share } as CSSProperties}>
      <span className="meter-gatsby" />
      <span className="meter-goatly" />
    </span>
  )
}

export function SpeedSection() {
  return (
    <section className="section band py-24 md:py-40">
      <div className={container}>
        <SectionHead
          index={2}
          eyebrow="Build speed"
          title={
            <>
              Up to <span className="text-hat">2.8×</span> faster builds.
            </>
          }
        />
        <div data-reveal="" className="race-wrap rise mx-auto max-w-3xl">
          <Race />
        </div>

        <ul className="mt-24 grid gap-x-10 gap-y-14 md:mt-32 md:grid-cols-3">
          <li data-reveal="" className="rise">
            <CountUp to={75} suffix="%" className="stat-number text-hat" />
            <span className="stat-label text-cream">less peak memory</span>
            <Meter share={1057 / 4245} />
            <span className="stat-note">Cold build on Node: 1,057 MB. Gatsby: 4,245 MB</span>
          </li>
          <li data-reveal="" className="rise" style={nth(1)}>
            <CountUp to={20} suffix="×" className="stat-number text-hat" />
            <span className="stat-label text-cream">faster bundling</span>
            <Meter share={0.8 / 16.3} />
            <span className="stat-note">One phase of the cold build: 0.8 s. Gatsby: 16.3 s</span>
          </li>
          <li data-reveal="" className="rise" style={nth(2)}>
            <CountUp to={2.7} decimals={1} suffix="×" className="stat-number text-hat" />
            <span className="stat-label text-cream">faster sourcing</span>
            <Meter share={7.2 / 19.1} />
            <span className="stat-note">
              Another phase, reading the 20,000 Markdown files: 7.2 s. Gatsby: 19.1 s
            </span>
          </li>
        </ul>

        <p className="footnote text-cream/60">
          Cold builds of one benchmark site: 20,000 Markdown posts (21,022 pages) on machines with 4
          cores and 15 GB, against Gatsby 5.16.1. Other sites will differ.{" "}
          <a href={`${GITHUB}/blob/develop/docs/benchmarks.md`} className={link}>
            Benchmarks
          </a>
        </p>
      </div>
    </section>
  )
}
