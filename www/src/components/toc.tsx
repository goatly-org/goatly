import { useEffect, useState } from "react"

export interface Heading {
  id: string
  value: string
  depth: number
}

/** the id of the section that is at the top of the screen */
function useCurrentSection(headings: Heading[]) {
  const [current, setCurrent] = useState<string>()
  useEffect(() => {
    const elements = headings
      .map((heading) => document.getElementById(heading.id))
      .filter((element) => element !== null)
    let frame = 0
    const update = () => {
      frame = 0
      // the last heading above the upper third of the screen
      const line = window.innerHeight / 3
      setCurrent(
        elements.findLast(
          (element) => !element.hidden && element.getBoundingClientRect().top < line,
        )?.id,
      )
    }
    const schedule = () => {
      frame ||= requestAnimationFrame(update)
    }
    update()
    window.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
    }
  }, [headings])
  return current
}

/** the sections of a page */
export function Toc({ headings }: { headings: Heading[] }) {
  const current = useCurrentSection(headings)
  return (
    <nav aria-label="On this page" className="toc">
      <h2>On this page</h2>
      <ul>
        {headings.map((heading) => (
          <li key={heading.id} data-depth={heading.depth}>
            <a href={`#${heading.id}`} aria-current={heading.id === current ? "true" : undefined}>
              {heading.value}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  )
}
