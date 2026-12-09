import type { CSSProperties } from "react"
import { container, SectionHead } from "../components/section"

const SWAPS = [
  { part: "Bundler", old: "webpack", now: "Vite 8 + Rolldown" },
  { part: "Transforms", old: "Babel", now: "oxc" },
  { part: "Config", old: "CommonJS", now: "TypeScript + ESM" },
  { part: "Runtime", old: "Node.js", now: "Node.js or Bun" },
  { part: "Cache", old: "LMDB", now: "Built-in SQLite" },
  // docs/architecture-memory.md: the heap limit and the query workers follow the machine's memory
  { part: "Memory", old: "--max-old-space-size", now: "Self-tuning" },
]

// Gatsby 5 APIs that goatly implements with the same signatures
const APIS = [
  [
    "createPages",
    "sourceNodes",
    "onCreateNode",
    "createSchemaCustomization",
    "createResolvers",
    "createNodeField",
    "createTypes",
    "onCreatePage",
    "onPostBuild",
    "gatsby-source-filesystem",
    "gatsby-transformer-remark",
  ],
  [
    "<Link>",
    "useStaticQuery",
    "graphql",
    "<Head>",
    "<Script>",
    "navigate",
    "wrapRootElement",
    "wrapPageElement",
    "onRenderBody",
    "onRouteUpdate",
    "gatsby-plugin-sitemap",
  ],
]

function Marquee({ items, reverse = false }: { items: string[]; reverse?: boolean }) {
  return (
    <div className="marquee" data-reverse={reverse ? "" : undefined}>
      {/* the second copy only fills the loop */}
      {[false, true].map((copy) => (
        <ul key={String(copy)} aria-hidden={copy ? "true" : undefined} className="marquee-items">
          {items.map((item) => (
            <li key={item} className="marquee-item">
              <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden="true">
                <path d="M3 8.5 L6.5 12 L13 4.5" />
              </svg>
              {item}
            </li>
          ))}
        </ul>
      ))}
    </div>
  )
}

export function EngineSection() {
  return (
    <section className="overflow-x-clip py-24 md:py-40">
      <div className={container}>
        <SectionHead index={3} eyebrow="Toolchain" title="New engine. Same APIs." />
        <ul data-reveal="" className="flip-grid grid grid-cols-2 gap-4 md:grid-cols-3 md:gap-5">
          {SWAPS.map((swap, i) => (
            <li key={swap.part} className="flip" style={{ "--i": i } as CSSProperties}>
              <div className="flip-card">
                <p className="flip-face flip-old" aria-hidden="true">
                  <span className="flip-part">{swap.part}</span>
                  <span className="flip-value">{swap.old}</span>
                </p>
                <p className="flip-face flip-new">
                  <span className="flip-part">{swap.part}</span>
                  <span className="flip-value">{swap.now}</span>
                  <s className="flip-was">{swap.old}</s>
                </p>
              </div>
            </li>
          ))}
        </ul>
      </div>
      <div data-reveal="" className="rise mt-20 md:mt-28">
        <div className={container}>
          <p id="still-works" className="eyebrow">
            <span className="eyebrow-index">
              <svg viewBox="0 0 16 16" className="eyebrow-check" aria-hidden="true">
                <path d="M3 8.5 L6.5 12 L13 4.5" />
              </svg>
            </span>
            Still works
          </p>
        </div>
        <div role="group" aria-labelledby="still-works" className="flex flex-col gap-4">
          <Marquee items={APIS[0]!} />
          <Marquee items={APIS[1]!} reverse />
        </div>
      </div>
    </section>
  )
}
