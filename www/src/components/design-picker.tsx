/*
 * TEMPORARY: the three redesigns of this page, to choose from. Each one is a stylesheet in
 * styles/designs, scoped to <html data-design="…">; gatsby-ssr.tsx sets the attribute (and
 * `?design=b` changes it). Once one is chosen, the other two and this picker go.
 */
export const DESIGNS = [
  { id: "a", name: "Refined" },
  { id: "b", name: "Blueprint" },
  { id: "c", name: "Summit" },
] as const

export const DEFAULT_DESIGN = DESIGNS[0].id

export function DesignPicker() {
  return (
    <nav className="design-picker" aria-label="Design variant">
      <span className="design-picker-label">Design</span>
      {DESIGNS.map((design) => (
        // a plain link: the page loads again, and the script in <head> applies the design
        <a key={design.id} href={`?design=${design.id}`} data-design-option={design.id}>
          <b>{design.id.toUpperCase()}</b> {design.name}
        </a>
      ))}
    </nav>
  )
}
