import { Link } from "gatsby"

export default function Page() {
  return (
    <main>
      <h1>Home</h1>
      <Link id="next" to="/de/about/">
        /de/about/
      </Link>
    </main>
  )
}
