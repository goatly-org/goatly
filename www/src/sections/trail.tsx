import type { CSSProperties } from "react"
import { GoatScene } from "../components/goat"
import { container, SectionHead } from "../components/section"

const WIDTH = 960
const HEIGHT = 400

// The drawing below, in its 960 × 400 coordinates: the trail leaves base camp along the foot of the
// range, and a path zigzags from it up to each summit. `start`: when the trail reaches that path, in
// seconds after the drawing scrolls into view.
const TRUNK = "M170 348 L250 342 L712 342"
const SUMMITS = [
  {
    name: "Astro",
    x: 330,
    y: 150,
    start: 0.5,
    path: "M250 342 L356 300 L290 256 L350 212 L330 152",
  },
  {
    name: "React Router",
    x: 545,
    y: 62,
    start: 0.9,
    path: "M440 342 L612 286 L478 226 L594 166 L518 108 L545 64",
  },
  {
    name: "TanStack Start",
    x: 775,
    y: 128,
    start: 1.4,
    path: "M712 342 L862 300 L738 252 L806 204 L758 162 L775 130",
  },
]

/** a dotted path, drawn from its start to its end through the mask */
function Path({ id, d, style }: { id: string; d: string; style?: CSSProperties }) {
  return (
    <>
      <mask id={id} maskUnits="userSpaceOnUse" width={WIDTH} height={HEIGHT}>
        <path className="path-draw" pathLength="1" d={d} style={style} />
      </mask>
      <path className="path" d={d} mask={`url(#${id})`} />
    </>
  )
}

export function TrailSection() {
  return (
    <section className={`section section-trail ${container} pt-24 pb-16 md:pt-40 md:pb-24`}>
      <SectionHead index={4} eyebrow="Way out" title="Leave when you’re ready.">
        On Vite, ESM and React 19, the next framework is a short climb away.
      </SectionHead>
      <div data-reveal="" className="trail relative mt-20">
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          className="w-full overflow-visible"
          aria-hidden="true"
        >
          {/* the range behind */}
          <path
            className="peak-far"
            d="M60 360 L210 228 L300 300 L420 190 L560 330 L690 214 L900 360 Z"
          />
          {/* the three summits */}
          <path className="peak" d="M170 360 L330 150 L490 360 Z" />
          <path className="peak" d="M590 360 L775 128 L940 360 Z" />
          <path className="peak peak-front" d="M340 360 L545 62 L750 360 Z" />
          <path className="snow" d="M330 150 L362 192 L343 184 L330 200 L316 184 L298 192 Z" />
          <path className="snow" d="M775 128 L810 177 L789 168 L775 186 L760 168 L740 172 Z" />
          <path className="snow" d="M545 62 L590 127 L565 116 L545 138 L524 116 L500 127 Z" />
          <path className="ground" d="M20 360 H940" />
          <Path id="trail-trunk" d={TRUNK} style={{ "--draw": "1.4s" } as CSSProperties} />
          {SUMMITS.map((summit, i) => (
            <g key={summit.name} style={{ "--start": `${summit.start}s` } as CSSProperties}>
              <Path id={`trail-${i}`} d={summit.path} />
              <g className="flag" style={{ transformOrigin: `${summit.x}px ${summit.y}px` }}>
                <path className="flag-pole" d={`M${summit.x} ${summit.y} v-44`} />
                <path className="flag-cloth" d={`M${summit.x} ${summit.y - 44} l34 11 l-34 11 Z`} />
              </g>
            </g>
          ))}
          {/* base camp: a small goat that stands still (no idle loops, no nod, see layout.tsx) */}
          <svg x="92" y="299" width="72" height="62" viewBox="20 30 162 140" className="goat-still">
            <GoatScene variant="static" outline shadow={false} />
          </svg>
        </svg>
        <ul>
          {SUMMITS.map((summit) => (
            <li
              key={summit.name}
              className="trail-label"
              style={
                {
                  "--start": `${summit.start}s`,
                  left: `${(summit.x / WIDTH) * 100}%`,
                  top: `${((summit.y - 52) / HEIGHT) * 100}%`,
                } as CSSProperties
              }
            >
              {summit.name}
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
