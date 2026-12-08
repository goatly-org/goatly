import { GoatScene, type GoatVariant } from "./goat"
import { WORDMARK_TEXT } from "./wordmark-text"

/** assets/brand/logo/goatly-wordmark-*.svg, inline: the lettering takes the text colour */
export function Wordmark({ variant, className }: { variant: GoatVariant; className?: string }) {
  return (
    <svg
      viewBox="0 0 410 104"
      className={`wordmark goat-idle goat-tip ${className ?? ""}`}
      data-variant={variant}
      role="img"
      aria-label="goatly"
    >
      <g transform="scale(0.52)">
        <GoatScene variant={variant} tile />
      </g>
      <path className="lettering" fill="currentColor" d={WORDMARK_TEXT} />
    </svg>
  )
}
