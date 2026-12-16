import { Link, type HeadFC, type PageProps } from "gatsby"
import { GoatAvatar } from "../components/goat-avatar"
import { goatPath, goats } from "../goats"

interface Context {
  slug: string
  previous: string | null
  next: string | null
}

const bySlug = (slug: string | null) => goats.find((goat) => goat.slug === slug)

export default function GoatPage({ pageContext }: PageProps<object, Context>) {
  const goat = bySlug(pageContext.slug)!
  const previous = bySlug(pageContext.previous)
  const next = bySlug(pageContext.next)
  return (
    <article className="goat">
      <GoatAvatar goat={goat} size="large" />
      <h1 className="goat-name" style={{ viewTransitionName: `goat-name-${goat.slug}` }}>
        {goat.name}
      </h1>
      <p className="breed">{goat.breed}</p>
      <p>{goat.bio}</p>
      <nav className="pager">
        {/* types: ["back"] animates these links like going back: the page slides in from the left */}
        {previous && (
          <Link to={goatPath(previous)} viewTransition={{ types: ["back"] }} id="previous">
            ← {previous.name}
          </Link>
        )}
        <Link to="/" viewTransition={{ types: ["back"] }} id="to-herd">
          All goats
        </Link>
        {next && (
          <Link to={goatPath(next)} id="next">
            {next.name} →
          </Link>
        )}
      </nav>
    </article>
  )
}

export const Head: HeadFC<object, Context> = ({ pageContext }) => (
  <title>{bySlug(pageContext.slug)!.name}</title>
)
