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
      {/* (prefetch tests) */}
      <Link to="/products/product-2" id="to-hover" prefetch="intent">
        Product 2
      </Link>
      <Link to="/" id="to-focus" prefetch="intent">
        Home
      </Link>
      <Link to="/products/product-1" id="to-press" prefetch="intent">
        Product 1
      </Link>
      <Link to="/products/product-3" id="to-never" prefetch={false}>
        Product 3
      </Link>
      {/* a plain link to a fragment of the page: the browser creates the history entry */}
      <a href="#about-bottom" id="to-bottom">
        Bottom
      </a>
      {/* tall enough to scroll (scroll restoration tests) */}
      <div style={{ height: 3000 }} />
      <p id="about-bottom">Bottom</p>
      <div style={{ height: 1000 }} />
    </>
  )
}

export const Head = () => <title>About</title>
