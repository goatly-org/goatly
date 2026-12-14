import { Link, type HeadFC } from "gatsby"
import { GoatAvatar } from "../components/goat-avatar"
import { goatPath, goats } from "../goats"

export default function Herd() {
  return (
    <>
      <h1>The herd</h1>
      <p>Open a goat: its picture morphs into the one on its page, and the rest cross-fades.</p>
      <ul className="herd">
        {goats.map((goat) => (
          <li key={goat.slug}>
            <Link to={goatPath(goat)} className="card" id={`goat-${goat.slug}`}>
              <GoatAvatar goat={goat} size="small" />
              <span style={{ viewTransitionName: `goat-name-${goat.slug}` }}>{goat.name}</span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  )
}

export const Head: HeadFC = () => <title>The herd</title>
