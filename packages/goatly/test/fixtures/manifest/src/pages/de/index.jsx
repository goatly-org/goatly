import { Link } from "gatsby"

export default function Page() {
  return (
    <main>
      <h1>Start</h1>
      <Link id="next" to="/about/">
        /about/
      </Link>
    </main>
  )
}
