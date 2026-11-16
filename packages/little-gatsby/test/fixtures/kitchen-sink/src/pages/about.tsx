import { Link, withPrefix } from "gatsby"

export default function About() {
  // (the incremental build tests make this page fail while rendering)
  if (typeof process !== "undefined" && process.env?.KS_FAIL_ABOUT === "1")
    throw new Error("about page failed on purpose")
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
