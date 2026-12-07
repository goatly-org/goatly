import { useId } from "react"

// The goat of assets/brand/logo/goatly-icon.svg, in the 200 × 200 coordinates of the tile, with
// the class names of assets/brand/motion (goat, head, hat, ear, eye, tail, body, leg1 … leg4) so the
// parts can be animated.
const CREAM = "#F3EDE2"

function GoatShapes({ filter }: { filter?: string }) {
  return (
    <g transform="translate(-128,10.6) scale(1.708)" filter={filter}>
      {/* trot and jump (the build race, see global.css) */}
      <g className="goat">
        <GoatParts />
      </g>
    </g>
  )
}

function GoatParts() {
  return (
    <>
      <path className="tail" d="M99 61 L89 50 L103 57 Z" fill={CREAM} />
      <rect className="leg1" x="100" y="70" width="7" height="22" rx="3.5" fill={CREAM} />
      <rect className="leg2" x="111" y="70" width="7" height="22" rx="3.5" fill={CREAM} />
      <rect className="leg3" x="132" y="70" width="7" height="22" rx="3.5" fill={CREAM} />
      <rect className="leg4" x="141" y="70" width="7" height="22" rx="3.5" fill={CREAM} />
      <rect className="body" x="96" y="56" width="52" height="24" rx="12" fill={CREAM} />
      {/* nod (on click) › hat tip head tilt (on hover) › idle look and hat drop */}
      <g className="head-nod">
        <g className="head-tip">
          <g className="head">
            <path
              d="M152 36 C146 22 136 16 124 20"
              stroke="#C9B79C"
              strokeWidth="6"
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M136 62 L150 38 C154 32 162 31 167 35 L177 49 C179 53 175 58 170 56 L159 52 L150 70 Z"
              fill={CREAM}
            />
            <path d="M169 55 L167 67 L162 55 Z" fill={CREAM} />
            <path className="ear" d="M150 45 L137 49 L148 52 Z" fill="#E2D6C3" />
            <g className="eye-wink">
              <circle className="eye" cx="162" cy="45" r="2.4" fill="#1E2227" />
            </g>
            <g className="hat-tip">
              <g className="hat">
                <path d="M144 37 C144 27 150 21 158.5 21 C167 21 173 27 173 37 Z" fill="#FFB800" />
                <rect x="157" y="22" width="3" height="15" rx="1.5" fill="#E59E00" />
                <rect x="141" y="35" width="37" height="5" rx="2.5" fill="#FFB800" />
                <rect x="141" y="38.5" width="37" height="1.5" rx="0.75" fill="#E59E00" />
              </g>
            </g>
          </g>
        </g>
      </g>
    </>
  )
}

/**
 * - `sink`: the goat of the homepage hero. Its shadow opens into a hole and it climbs in.
 * - `rise`: the goat of the header on the homepage. It climbs out of a hole, in sync with `sink`.
 * - `static`: the goat at rest.
 *
 * The motion follows the `--climb` custom property (0 … 1, see layout.tsx and global.css).
 */
export type GoatVariant = "sink" | "rise" | "static"

/** The goat with its shadow, in the 200 × 200 coordinates of the tile. */
export function GoatScene({
  variant,
  tile = false,
  outline = false,
  shadow = true,
}: {
  variant: GoatVariant
  /** draw the charcoal tile behind the goat */
  tile?: boolean
  /** outline the goat in charcoal, so it stands out on a light background */
  outline?: boolean
  /** draw the ground shadow (the hole of the climb) */
  shadow?: boolean
}) {
  const id = useId()
  const clip = `${id}-clip`
  const outlineFilter = `${id}-outline`
  return (
    <g className="goat-scene" data-variant={variant}>
      {tile && <rect className="tile" width="200" height="200" rx="46" fill="#1E2227" />}
      <defs>
        {/* everything below the middle of the hole is inside it */}
        <clipPath id={clip}>
          <rect x="-100" y="-200" width="400" height="371" />
        </clipPath>
        {outline && (
          <filter
            id={outlineFilter}
            filterUnits="userSpaceOnUse"
            x="40"
            y="-80"
            width="200"
            height="200"
          >
            <feMorphology in="SourceAlpha" operator="dilate" radius="1.6" result="edge" />
            <feFlood floodColor="#1E2227" />
            <feComposite in2="edge" operator="in" />
            <feMerge>
              <feMergeNode />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        )}
      </defs>
      {shadow && <ellipse className="hole" cx="100" cy="171" rx="61" ry="6" />}
      <g clipPath={`url(#${clip})`}>
        <g className="climber">
          <GoatShapes filter={outline ? `url(#${outlineFilter})` : undefined} />
        </g>
      </g>
    </g>
  )
}
