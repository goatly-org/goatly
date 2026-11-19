import { Link, withPrefix } from "gatsby"
// `require()` in an ES module, as webpack allowed (develop serves it unbundled)
const { greeting } = require("../components/greeting")

export default function About() {
  // (the incremental build tests make this page fail while rendering)
  if (typeof process !== "undefined" && process.env?.KS_FAIL_ABOUT === "1")
    throw new Error("about page failed on purpose")
  return (
    <>
      <p id="greeting">{greeting}</p>
      <h1 data-prefixed={withPrefix("/x")}>About</h1>
      <Link to="/scripts" id="to-scripts">
        Scripts
      </Link>
    </>
  )
}

export const Head = () => <title>About</title>
