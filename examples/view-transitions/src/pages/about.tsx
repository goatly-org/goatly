import { Link, type HeadFC } from "gatsby"

export default function About() {
  return (
    <>
      <h1>About</h1>
      <p>
        The link to this page has <code>viewTransition={"{false}"}</code>, so it shows up without an
        animation. Every other navigation runs in a view transition, also back and forward.
      </p>
      <p>
        <Link to="/">Back to the herd</Link>
      </p>
    </>
  )
}

export const Head: HeadFC = () => <title>About</title>
