import { Link, type HeadFC } from "gatsby"
import { GoatAvatar } from "../components/goat-avatar"
import { goatPath, goats } from "../goats"

export default function Herd() {
  return (
    <>
      <h1>The herd</h1>
      <p>Open a goat: its picture and name morph into the ones on its page, and the rest slides.</p>
      <ul className="herd">
        {goats.map((goat) => (
          <li key={goat.slug}>
            <Link to={goatPath(goat)} className="card" id={`goat-${goat.slug}`}>
              <GoatAvatar goat={goat} size="small" />
              <span className="goat-name" style={{ viewTransitionName: `goat-name-${goat.slug}` }}>
                {goat.name}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  )
}

export const Head: HeadFC = () => <title>The herd</title>
