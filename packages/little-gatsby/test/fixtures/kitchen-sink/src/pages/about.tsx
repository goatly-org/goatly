import { Link, withPrefix } from "gatsby"

export default function About() {
  return (
    <>
      <h1 data-prefixed={withPrefix("/x")}>About</h1>
      <Link to="/partytown" id="to-partytown">
        Partytown
      </Link>
    </>
  )
}

export const Head = () => <title>About</title>
