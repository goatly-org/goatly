import type { Goat } from "../goats"

/**
 * The goat's picture. Its view-transition-name is the same in the list and on the goat's page, so
 * the browser morphs one into the other. A name must be unique on a page.
 */
export function GoatAvatar({ goat, size }: { goat: Goat; size: "small" | "large" }) {
  return (
    <div
      className={`avatar avatar-${size}`}
      style={{ background: goat.color, viewTransitionName: `goat-${goat.slug}` }}
      aria-hidden="true"
    >
      {goat.name[0]}
    </div>
  )
}
